// Runs a recovered codec in a separate Node process. The parent keeps every
// file write and oracle call; the child only turns bytes into JSON fields and
// fields back into bytes. Each request has a timeout and the child is killed
// on close, on timeout, or if it exits.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const RUNNER = fileURLToPath(new URL('./codec-runner.mjs', import.meta.url));
const DEFAULT_TIMEOUT_MS = 30000;
const ENV_KEEP = ['PATH', 'Path', 'SystemRoot', 'SystemDrive', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL'];

function reviveError(err) {
  const e = new Error(err?.message || 'codec error');
  if (err?.name) e.name = err.name;
  return e;
}

export async function openCodec(codecPath, opts = {}) {
  const abs = resolve(codecPath);
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const scratch = mkdtempSync(join(tmpdir(), 'reliquary-codec-'));
  const env = {};
  for (const k of ENV_KEEP) if (process.env[k] !== undefined) env[k] = process.env[k];

  const child = spawn(process.execPath, ['--max-old-space-size=512', RUNNER, abs], {
    cwd: scratch,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  });

  let stderrTail = '';
  let exited = false;
  let dead = false;
  let exitInfo = '';
  let closed = false;
  let nextId = 1;
  const pending = new Map();
  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
  readyPromise.catch(() => {});

  const tail = () => stderrTail.trim().slice(-500);

  const failAll = (err) => {
    dead = true;
    rejectReady(err);
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  };

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c) => { stderrTail = (stderrTail + c).slice(-4000); });
  child.stdin.on('error', () => { /* reported through exit */ });
  child.on('error', (e) => {
    exited = true;
    failAll(new Error(`could not start codec process: ${e.message}`));
  });
  child.on('exit', (code, signal) => {
    exited = true;
    exitInfo = `codec process exited (code=${code}, signal=${signal})${tail() ? `: ${tail()}` : ''}`;
    failAll(new Error(exitInfo));
    if (closed || dead) removeScratch();
  });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg && typeof msg.ready === 'boolean') { resolveReady(msg); return; }
    if (msg && msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(p.timer);
      p.resolve(msg);
    }
  });

  const readyTimer = setTimeout(() => {
    failAll(new Error(`codec did not load within ${timeoutMs} ms`));
    try { child.kill(); } catch {}
  }, timeoutMs);

  let scratchRemoved = false;
  const removeScratch = () => {
    if (scratchRemoved) return;
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      scratchRemoved = true;
    } catch {}
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearTimeout(readyTimer);
    try { rl.close(); } catch {}
    try { child.stdin.end(); } catch {}
    try { child.kill(); } catch {}
    removeScratch();
  };

  let ready;
  try {
    ready = await readyPromise;
  } catch (e) {
    cleanup();
    throw e;
  }
  clearTimeout(readyTimer);

  if (!ready.ready) {
    cleanup();
    const e = reviveError(ready.error);
    throw new Error(`${e.name}: ${e.message}`);
  }

  const request = (payload, op) => new Promise((res, rej) => {
    if (dead || exited || closed) { rej(new Error(exitInfo || 'codec process is not running')); return; }
    const id = nextId++;
    const timer = setTimeout(() => {
      const err = new Error(`codec ${op} timed out after ${timeoutMs} ms`);
      failAll(err);
      try { child.kill(); } catch {}
    }, timeoutMs);
    pending.set(id, { resolve: res, reject: rej, timer });
    try {
      child.stdin.write(JSON.stringify({ ...payload, id }) + '\n');
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      rej(new Error(`could not send request to codec process: ${e.message}`));
    }
  });

  return {
    schema: ready.schema,
    hasParse: !!ready.hasParse,
    hasBuild: !!ready.hasBuild,
    async parse(buffer) {
      if (!ready.hasParse) throw new Error('missing export function parse(buffer)');
      const resp = await request({ op: 'parse', data: Buffer.from(buffer).toString('base64') }, 'parse');
      if (!resp.ok) throw reviveError(resp.error);
      return JSON.parse(resp.json);
    },
    async build(fields) {
      if (!ready.hasBuild) throw new Error('missing export function build(fields)');
      const resp = await request({ op: 'build', json: JSON.stringify(fields) }, 'build');
      if (!resp.ok) throw reviveError(resp.error);
      return Buffer.from(resp.data, 'base64');
    },
    async close() { cleanup(); }
  };
}
