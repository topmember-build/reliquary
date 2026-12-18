// The Scout swarm: five Savant calls, each reading the SAME whole corpus in
// one request with a different lens. Reports are cached on disk and resumable.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { callSavant } from './savant.mjs';
import { SCOUTS, SCOUT_SYSTEM, scoutUserPrompt } from './prompts.mjs';
import { SCOUT_SCHEMA } from './schemas.mjs';
import {
  ensureDir, estimateTokens, fmtInt, loadApiKey, nowIso, parseArgs, parseIntOption,
  readJson, redact, sha256, writeJson, writeText
} from './util.mjs';

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export async function runScouts(caseDir, opts = {}) {
  const outDir = join(caseDir, 'out');
  const packPath = join(outDir, 'pack.txt');
  if (!existsSync(packPath)) throw new Error(`Run "pack" first: missing ${packPath}`);
  const corpus = readJson(join(outDir, 'corpus.json'));
  if (!corpus) throw new Error('Missing corpus.json; run pack first');
  const packText = readFileSync(packPath, 'utf8');
  const only = opts.only ? String(opts.only).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const validIds = new Set(SCOUTS.map((s) => s.id));
  if (only) {
    const unknown = only.filter((id) => !validIds.has(id));
    if (unknown.length) throw new Error(`unknown scout id(s): ${unknown.join(', ')}; valid ids: ${[...validIds].join(', ')}`);
  }
  const selected = SCOUTS.filter((s) => !only || only.includes(s.id));
  if (!selected.length) throw new Error('no scouts selected; use --only with one or more valid scout ids');
  // One huge request at a time. A 1.78M-token scout plus a retry can overlap
  // with a still-running server request; concurrency 1 stays under the 5M
  // concurrent-input limit even through a reset and retry.
  const concurrency = parseIntOption('concurrency', opts.concurrency, 1, 1);
  const maxTokens = parseIntOption('max-tokens', opts.maxTokens, 80000, 1);
  const apiKey = opts.apiKey;
  const model = opts.model;

  ensureDir(join(outDir, 'scouts'));
  const context = {
    case: corpus.case,
    packSha256: sha256(packText),
    packChars: packText.length,
    packEstTokens: estimateTokens(packText),
    corpusTrainFiles: corpus.trainFiles,
    startedAt: nowIso()
  };
  writeJson(join(outDir, 'scouts', 'run-context.json'), context);

  console.log(`[swarm] training corpus ${fmtInt(corpus.totalBytes)} bytes, ${fmtInt(packText.length)} chars, ~${fmtInt(context.packEstTokens)} est tokens`);
  console.log(`[swarm] scouts: ${selected.map((s) => s.id).join(', ')} | concurrency ${concurrency}`);

  const reports = await mapLimit(selected, concurrency, async (scout) => {
    const reportPath = join(outDir, 'scouts', `${scout.id}.json`);
    const receiptPath = join(outDir, 'scouts', `${scout.id}.receipt.json`);
    if (opts.resume && existsSync(reportPath) && existsSync(receiptPath)) {
      const cachedReceipt = readJson(receiptPath, null);
      if (cachedReceipt && cachedReceipt.packSha256 === context.packSha256) {
        console.log(`[${scout.id}] cached, skipping`);
        return { scout: scout.id, title: scout.title, json: readJson(reportPath), receipt: cachedReceipt, cached: true };
      }
      console.log(`[${scout.id}] cached report is for a different pack; calling again`);
    }
    const currentPack = readFileSync(packPath, 'utf8');
    if (sha256(currentPack) !== context.packSha256 || currentPack !== packText) throw new Error('pack.txt changed while the swarm was running; rerun the swarm');
    const user = scoutUserPrompt(scout, packText);
    const t0 = Date.now();
    console.log(`[${scout.id}] request ~${fmtInt(estimateTokens(user))} est tokens ...`);
    const res = await callSavant({
      system: SCOUT_SYSTEM,
      user,
      schema: SCOUT_SCHEMA,
      schemaName: `reliquary_${scout.id}_report`,
      model,
      apiKey,
      effort: opts.effort || 'high',
      maxTokens,
      promptCacheKey: `reliquary:${corpus.case}:${context.packSha256.slice(0, 16)}:${scout.id}:v1`,
      maxAttempts: 6,
      onProgress: (p) => console.log(`[${scout.id}] ${Math.round(p.elapsedMs / 1000)}s content=${p.contentChars} reasoning=${p.reasoningChars}`),
      onAttempt: (a) => {
        if (a.retryInMs) console.log(`[${scout.id}] retry in ${a.retryInMs}ms: ${a.error || a.status || ''}`);
      }
    });
    if (!res.json) {
      writeText(join(outDir, 'scouts', `${scout.id}.raw.txt`), res.content || '');
      throw new Error(`[${scout.id}] response was not valid JSON (finish=${res.finishReason}, chars=${(res.content || '').length}). Raw saved.`);
    }
    if (!Array.isArray(res.json.findings) || !Array.isArray(res.json.field_hypotheses)) {
      writeText(join(outDir, 'scouts', `${scout.id}.raw.txt`), res.content || '');
      throw new Error(`[${scout.id}] response JSON is missing findings/field_hypotheses arrays. Raw saved.`);
    }
    const receipt = {
      scout: scout.id,
      title: scout.title,
      lens: scout.charter,
      model: res.model,
      requestedModel: model || 'subq-savant-1.4',
      effort: opts.effort || 'high',
      startedAt: new Date(t0).toISOString(),
      elapsedMs: res.ms,
      attempts: res.attempts,
      finishReason: res.finishReason,
      usage: res.usage,
      contentChars: (res.content || '').length,
      reasoningChars: (res.reasoning || '').length,
      packSha256: context.packSha256,
      userPromptSha256: sha256(user),
      systemPromptSha256: sha256(SCOUT_SYSTEM),
      userPromptChars: user.length,
      userPromptEstTokens: estimateTokens(user),
      sourceFilesIncluded: false,
      rawContent: res.content
    };
    writeJson(reportPath, res.json);
    writeJson(receiptPath, receipt);
    console.log(`[${scout.id}] done in ${(res.ms / 1000).toFixed(1)}s | findings ${res.json.findings.length} | fields ${res.json.field_hypotheses.length}`);
    return { scout: scout.id, title: scout.title, json: res.json, receipt, cached: false };
  });

  // The index always summarizes every scout report present on disk, including
  // reports from earlier partial runs (`--only`).
  const allScouts = [];
  for (const s of SCOUTS) {
    const j = readJson(join(outDir, 'scouts', `${s.id}.json`), null);
    const r = readJson(join(outDir, 'scouts', `${s.id}.receipt.json`), null);
    if (!j) continue;
    const summed = (r?.usage?.prompt_tokens || 0) + (r?.usage?.completion_tokens || 0);
    const total = r?.usage?.total_tokens ?? (summed || null);
    allScouts.push({
      scout: s.id, title: s.title,
      cached: reports.find((x) => x.scout === s.id)?.cached ?? null,
      elapsedMs: r?.elapsedMs ?? null, usage: r?.usage ?? null,
      usageTotalTokens: total,
      findings: j.findings?.length ?? 0, fields: j.field_hypotheses?.length ?? 0,
      summary: j.summary || ''
    });
  }
  const summary = { ...context, finishedAt: nowIso(), scouts: allScouts };
  writeJson(join(outDir, 'scouts', 'index.json'), summary);
  return reports;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  const caseDir = args._[0];
  if (!caseDir) {
    console.error('usage: node src/swarm.mjs <caseDir> [--resume] [--concurrency 1] [--only id,id] [--model subq-savant-1.4] [--effort high] [--max-tokens 80000]');
    process.exit(2);
  }
  runScouts(caseDir, { ...args, maxTokens: args['max-tokens'] }).catch((e) => {
    console.error('[swarm] failed:', e.message);
    if (e.body) console.error(redact(JSON.stringify(e.body).slice(0, 600), loadKeySafe()));
    process.exit(1);
  });
}

function loadKeySafe() {
  try { return loadApiKey(); } catch { return ''; }
}
