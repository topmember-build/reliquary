// Thin client for the SubQ Savant Chat Completions API with retries and structured outputs.
// Uses node:https (not fetch: undici aborts after 5 minutes without headers) and streams the
// response as SSE so multi-minute, multi-million-token requests keep the connection alive and
// reasoning deltas arrive while the model thinks.
import http from 'node:http';
import https from 'node:https';
import { SUBQ_BASE_URL, DEFAULT_MODEL, loadApiKey, redact, sleep } from './util.mjs';

function postSse(urlString, headers, bodyString, { onDelta, onStart, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(urlString); } catch (e) { reject(e); return; }
    const lib = url.protocol === 'http:' ? http : https;
    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || undefined,
        path: url.pathname + url.search,
        method: 'POST',
        headers: { ...headers, accept: 'text/event-stream', 'content-length': Buffer.byteLength(bodyString) },
        timeout: timeoutMs > 0 ? timeoutMs : 0
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const isSse = String(res.headers['content-type'] || '').includes('text/event-stream');
        let buf = '';
        const content = [];
        const reasoning = [];
        let finishReason = '';
        let usage = null;
        let model = null;
        let id = null;
        let refusal = null;
        let done = false;
        let errorInStream = null;
        let nonSse = '';

        if (status < 200 || status >= 300 || !isSse) {
          // Error body (or an unexpected non-stream JSON body): buffer it as text.
          res.setEncoding('utf8');
          res.on('data', (c) => { nonSse += c; });
          res.on('end', () => resolve({ status, text: nonSse, sse: false }));
          res.on('error', reject);
          return;
        }

        onStart?.({ status, contentType: res.headers['content-type'] });

        const handleEvent = (payload) => {
          const data = payload.trim();
          if (!data) return;
          if (data === '[DONE]') { done = true; return; }
          let j;
          try { j = JSON.parse(data); } catch { return; }
          if (j.error) { errorInStream = j.error; return; }
          if (j.model) model = j.model;
          if (j.id) id = j.id;
          if (j.usage) usage = j.usage;
          const choice = j.choices?.[0];
          if (!choice) return;
          const delta = choice.delta ?? choice.message ?? {};
          if (typeof delta.content === 'string' && delta.content) content.push(delta.content);
          if (typeof delta.reasoning === 'string' && delta.reasoning) reasoning.push(delta.reasoning);
          if (typeof delta.refusal === 'string' && delta.refusal) refusal = delta.refusal;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          // Called on every choice event, including empty keepalive deltas emitted while the model reasons.
          const cl = content.reduce((s, x) => s + x.length, 0);
          const rl = reasoning.reduce((s, x) => s + x.length, 0);
          onDelta?.({ contentChars: cl, reasoningChars: rl });
        };

        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buf += chunk;
          // SSE events are separated by a blank line. Some servers send "\n\n", some "\r\n\r\n".
          let sep;
          while ((sep = buf.search(/\r?\n\r?\n/)) >= 0) {
            const rawEvent = buf.slice(0, sep);
            const sepLen = buf[sep] === '\r' ? 4 : 2;
            buf = buf.slice(sep + sepLen);
            const dataLines = rawEvent.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
            if (dataLines.length) handleEvent(dataLines.join('\n'));
          }
        });
        res.on('end', () => {
          if (buf.trim()) {
            const dataLines = buf.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, ''));
            if (dataLines.length) handleEvent(dataLines.join('\n'));
          }
          resolve({
            status, sse: true, done,
            text: { error: errorInStream, content: content.join(''), reasoning: reasoning.join(''), finishReason, usage, model, id, refusal }
          });
        });
        res.on('error', reject);
        res.on('aborted', () => reject(new Error('response aborted by server')));
      }
    );
    if (timeoutMs > 0) req.setTimeout(timeoutMs, () => req.destroy(new Error(`client timeout after ${timeoutMs} ms`)));
    else req.setTimeout(0);
    const timer = timeoutMs > 0 ? setTimeout(() => req.destroy(new Error(`client timeout after ${timeoutMs} ms`)), timeoutMs) : null;
    req.on('close', () => { if (timer) clearTimeout(timer); });
    req.on('error', reject);
    req.end(bodyString);
  });
}

export class SavantError extends Error {
  constructor(message, { status, code, type, body } = {}) {
    super(message);
    this.name = 'SavantError';
    this.status = status;
    this.code = code;
    this.type = type;
    this.body = body;
  }
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);

function parseJsonContent(raw) {
  if (raw == null) return null;
  let s = raw.trim();
  if (s.startsWith('```')) s = s.replace(/^```[a-zA-Z]*\s*\n?/, '').replace(/\n?```\s*$/, '');
  try { return JSON.parse(s); } catch {}
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first >= 0 && last > first) {
    const slice = s.slice(first, last + 1);
    try { return JSON.parse(slice); } catch {}
    try { return JSON.parse(slice.replace(/,\s*([}\]])/g, '$1')); } catch {}
  }
  return undefined; // unparseable
}

/**
 * One Chat Completions call with structured outputs, streamed over SSE.
 * @returns {Promise<{content:string, json:any, reasoning:string, refusal:string|null, finishReason:string, usage:any, model:string, ms:number, attempts:number, raw:any}>}
 */
export async function callSavant({
  system,
  user,
  schema,
  schemaName = 'result',
  model = DEFAULT_MODEL,
  effort = 'high',
  maxTokens = 160000,
  promptCacheKey,
  apiKey = loadApiKey(),
  baseUrl = SUBQ_BASE_URL,
  maxAttempts = 6,
  timeoutMs = 2_700_000,
  onAttempt,
  onProgress,
  stream = true,
  extraBody = {}
}) {
  const body = {
    model,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ],
    reasoning_effort: effort,
    max_tokens: maxTokens,
    prompt_cache_key: promptCacheKey,
    response_format: { type: 'json_schema', json_schema: { name: schemaName, strict: true, schema } },
    ...(stream ? { stream: true } : {}),
    ...extraBody
  };
  const bodyString = JSON.stringify(body);
  let lastErr;
  let attempt = 0;
  while (attempt < maxAttempts) {
    attempt++;
    const t0 = Date.now();
    try {
      onAttempt?.({ attempt, maxAttempts, requestBytes: bodyString.length });
      const res = await postSse(
        `${baseUrl}/chat/completions`,
        { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        bodyString,
        {
          timeoutMs,
          onStart: ({ status, contentType }) => onAttempt?.({ attempt, streamOpened: status, contentType }),
          onDelta: onProgress ? (() => { let n = 0; let last = 0; return (st) => { n++; if (n === 1 || Date.now() - last > 15000) { last = Date.now(); onProgress({ events: n, elapsedMs: Date.now() - t0, contentChars: st?.contentChars ?? 0, reasoningChars: st?.reasoningChars ?? 0 }); } }; })() : undefined
        }
      );
      const ms = Date.now() - t0;
      if (res.status < 200 || res.status >= 300) {
        let j = null;
        try { j = JSON.parse(res.text); } catch {}
        const err = j?.error ?? {};
        const code = err.code || err.type || '';
        const msg = `${res.status} ${code || 'error'}: ${redact(err.message || String(res.text).slice(0, 300), apiKey)}`;
        if (RETRYABLE_STATUS.has(res.status) && attempt < maxAttempts) {
          lastErr = new SavantError(msg, { status: res.status, code, type: err.type, body: j });
          const wait = Math.min(90_000, 2500 * 2 ** (attempt - 1)) * (0.7 + Math.random() * 0.6);
          onAttempt?.({ attempt, retryInMs: Math.round(wait), status: res.status, code });
          await sleep(wait);
          continue;
        }
        throw new SavantError(msg, { status: res.status, code, type: err.type, body: j });
      }

      // Non-stream fallback (if the server ever answers a JSON body directly).
      if (!res.sse) {
        let j = null;
        try { j = JSON.parse(res.text); } catch {}
        const choice = j?.choices?.[0];
        const content = choice?.message?.content ?? '';
        const reasoning = choice?.message?.reasoning ?? '';
        const finishReason = choice?.finish_reason ?? '';
        const refusal = choice?.message?.refusal ?? null;
        const json = parseJsonContent(content);
        return { content, json, reasoning, refusal, finishReason, usage: j?.usage ?? null, model: j?.model ?? model, ms, attempts: attempt, raw: j };
      }

      const s = res.text;
      if (s.error) {
        const code = s.error.code || s.error.type || '';
        const msg = `stream error ${code}: ${redact(s.error.message || '', apiKey)}`;
        lastErr = new SavantError(msg, { status: 502, code, type: s.error.type, body: s });
        if (attempt < maxAttempts) {
          const wait = Math.min(60_000, 2500 * 2 ** (attempt - 1)) * (0.7 + Math.random() * 0.6);
          onAttempt?.({ attempt, retryInMs: Math.round(wait), error: msg });
          await sleep(wait);
          continue;
        }
        throw lastErr;
      }
      if (!res.done) {
        // Stream closed before [DONE]: treat as a broken response and retry.
        const msg = `stream ended before [DONE] (finish_reason=${s.finishReason || 'none'}, content_chars=${(s.content || '').length}, reasoning_chars=${(s.reasoning || '').length})`;
        lastErr = new SavantError(msg);
        if (attempt < maxAttempts) {
          const wait = Math.min(60_000, 2500 * 2 ** (attempt - 1)) * (0.7 + Math.random() * 0.6);
          onAttempt?.({ attempt, retryInMs: Math.round(wait), error: msg });
          await sleep(wait);
          continue;
        }
        throw lastErr;
      }
      const json = parseJsonContent(s.content);
      // An empty answer is a transient model failure, not an answer.
      if (!String(s.content || '').trim() && !s.refusal && (s.finishReason === 'stop' || s.finishReason === 'length') && attempt < maxAttempts) {
        lastErr = new SavantError(`empty content with finish_reason=${s.finishReason}`);
        const wait = Math.min(60_000, 2000 * 2 ** (attempt - 1)) * (0.7 + Math.random() * 0.6);
        onAttempt?.({ attempt, retryInMs: Math.round(wait), error: `empty content (finish_reason=${s.finishReason})`, reasoningChars: String(s.reasoning || '').length, usage: s.usage ?? null });
        await sleep(wait);
        continue;
      }
      return {
        content: s.content || '',
        json,
        reasoning: s.reasoning || '',
        refusal: s.refusal || null,
        finishReason: s.finishReason || '',
        usage: s.usage || null,
        model: s.model || model,
        ms,
        attempts: attempt,
        raw: { id: s.id, model: s.model, finish_reason: s.finishReason, usage: s.usage, content_chars: (s.content || '').length, reasoning_chars: (s.reasoning || '').length }
      };
    } catch (e) {
      if (e instanceof SavantError && e.status && !RETRYABLE_STATUS.has(e.status)) throw e;
      lastErr = e;
      if (attempt < maxAttempts) {
        const wait = Math.min(90_000, 2500 * 2 ** (attempt - 1)) * (0.7 + Math.random() * 0.6);
        onAttempt?.({ attempt, retryInMs: Math.round(wait), error: e.name + ': ' + redact(e.message, apiKey) });
        await sleep(wait);
        continue;
      }
      throw new SavantError(`Request failed after ${attempt} attempts: ${e.name}: ${redact(e.message, apiKey)}`);
    }
  }
  throw lastErr ?? new SavantError('Request failed');
}

export async function listModels({ apiKey = loadApiKey(), baseUrl = SUBQ_BASE_URL } = {}) {
  const res = await fetch(`${baseUrl}/models`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  if (!res.ok) throw new SavantError(`${res.status}: ${redact(text.slice(0, 300), apiKey)}`, { status: res.status });
  const j = JSON.parse(text);
  return (j.data || j.models || []).map((m) => m.id || m.name);
}
