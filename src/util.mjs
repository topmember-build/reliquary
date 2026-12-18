import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const SUBQ_BASE_URL = 'https://api.subq.ai/v1';
export const DEFAULT_MODEL = 'subq-savant-1.4';

export const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function loadApiKey() {
  if (process.env.SUBQ_API_KEY && process.env.SUBQ_API_KEY.trim()) return process.env.SUBQ_API_KEY.trim();
  const p = join(homedir(), '.config', 'opencode', 'subq-api-key');
  if (existsSync(p)) {
    const key = readFileSync(p, 'utf8').trim();
    if (key) return key;
  }
  throw new Error('No SubQ API key found. Set SUBQ_API_KEY or save it to ~/.config/opencode/subq-api-key');
}

export function redact(text, key) {
  if (!key) return String(text ?? '');
  return String(text ?? '').split(key).join('[redacted]');
}

const DEFAULT_BOOLEAN_FLAGS = new Set(['resume', 'help']);

export function parseArgs(argv, { booleans = DEFAULT_BOOLEAN_FLAGS } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out._.push(a); continue; }
    let key = a.slice(2);
    let val;
    const eq = key.indexOf('=');
    if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
    if (val !== undefined) {
      out[key] = booleans.has(key) ? !/^(false|0|no)$/i.test(val) : val;
      continue;
    }
    if (booleans.has(key)) {
      if (i + 1 < argv.length && /^(true|false)$/i.test(argv[i + 1])) out[key] = argv[++i].toLowerCase() === 'true';
      else out[key] = true;
      continue;
    }
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[key] = argv[++i];
    else out[key] = true;
  }
  return out;
}

export function parseIntOption(name, raw, fallback, min = 0) {
  if (raw === undefined) return fallback;
  if (typeof raw === 'boolean') throw new Error(`--${name} requires a number`);
  const s = String(raw).trim();
  if (!/^-?\d+$/.test(s)) throw new Error(`--${name} must be an integer, got: ${raw}`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < min) throw new Error(`--${name} must be an integer >= ${min}, got: ${raw}`);
  return n;
}

export const fmtInt = (n) => Number(n ?? 0).toLocaleString('en-US');
export const pct = (num, den, digits = 1) => (den ? (100 * num / den).toFixed(digits) + '%' : 'n/a');

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true });
}

export function readJson(path, fallback = null) {
  if (!existsSync(path)) return fallback;
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeAtomic(path, data) {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
}

export function writeJson(path, value) {
  writeAtomic(path, JSON.stringify(value, null, 2) + '\n');
}

export function writeText(path, value) {
  writeAtomic(path, value);
}

export function nowIso() {
  return new Date().toISOString();
}

// Conservative planning estimate for dense hexdumps. Savant's tokenizer uses
// about two characters per token on hex + ASCII rows; receipts are the source
// of truth for actual usage.
export function estimateTokens(text) {
  return Math.ceil(String(text || '').length / 2.0);
}
