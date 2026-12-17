// Mutation: parse a sample, change fields by path, rebuild, and hand the new
// file to the untouched original app. A pure round-trip can be faked with a
// pass-through; an accepted edit cannot.
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureDir, nowIso, readJson, sha256 } from './util.mjs';
import { firstDiff, oracleInspect, runOracle } from './verify.mjs';

export function parseSetArg(s) {
  const eq = s.indexOf('=');
  if (eq < 1) throw new Error(`--set expects path=value, got: ${s}`);
  return [s.slice(0, eq), s.slice(eq + 1)];
}

export function coerceValue(raw) {
  const s = String(raw);
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null') return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
    try { return JSON.parse(s); } catch {}
  }
  return s;
}

export function setPath(obj, path, value) {
  const tokens = [];
  for (const part of path.split('.')) {
    const m = part.match(/^([^\[\]]+)((\[\d+\])*)$/);
    if (!m) throw new Error(`bad path: ${path}`);
    tokens.push(m[1]);
    for (const idx of (m[2].match(/\d+/g) || [])) tokens.push(Number(idx));
  }
  let cur = obj;
  for (let i = 0; i < tokens.length - 1; i++) {
    const k = tokens[i];
    if (cur[k] === undefined || cur[k] === null) cur[k] = typeof tokens[i + 1] === 'number' ? [] : {};
    cur = cur[k];
  }
  cur[tokens[tokens.length - 1]] = value;
  return obj;
}

export function getPath(obj, path) {
  const tokens = [];
  for (const part of String(path).split('.')) {
    const m = part.match(/^([^\[\]]+)((\[\d+\])*)$/);
    if (!m) return undefined;
    tokens.push(m[1]);
    for (const idx of (m[2].match(/\d+/g) || [])) tokens.push(Number(idx));
  }
  let cur = obj;
  for (const k of tokens) {
    if (cur == null) return undefined;
    cur = cur[k];
  }
  return cur;
}

export async function loadCodec(caseDir) {
  const p = join(caseDir, 'out', 'codec.mjs');
  if (!existsSync(p)) throw new Error('Missing out/<case>/codec.mjs; run build first');
  return import(pathToFileURL(resolve(p)).href + `?v=${Date.now()}`);
}

export function sampleBuffer(caseDir, rel) {
  const safe = String(rel).replace(/\\/g, '/');
  if (!/^(train|heldout)\/[A-Za-z0-9._-]+$/.test(safe)) throw new Error(`invalid sample reference: ${rel}`);
  const p = join(caseDir, 'samples', safe);
  if (!existsSync(p)) throw new Error(`sample not found: ${rel}`);
  return readFileSync(p);
}

export async function mutateFile(caseDir, { base, sets = [], outFile = null }) {
  const codec = await loadCodec(caseDir);
  const original = sampleBuffer(caseDir, base);
  const fields = JSON.parse(JSON.stringify(codec.parse(original)));
  const changes = [];
  for (const [path, value] of sets) {
    const before = getPath(fields, path);
    setPath(fields, path, value);
    changes.push({ path, before, after: value });
  }
  const built = Buffer.from(await codec.build(fields));
  const outDir = join(caseDir, 'out');
  const target = outFile ? resolve(outFile) : join(outDir, 'mutated', `${base.replace(/[\\/]/g, '-')}-edited.cind`);
  ensureDir(resolve(target, '..'));
  const fs = await import('node:fs');
  fs.writeFileSync(target, built);

  const o = runOracle(caseDir, target, 'validate');
  let oracle = null;
  let oracleError = null;
  if (o.ok) {
    try { oracle = oracleInspect(caseDir, target); } catch (e) { oracleError = e.message; }
  } else {
    oracleError = (o.stderr || o.error || 'rejected').trim();
  }
  const diff = firstDiff(original, built);
  const diffOffsets = [];
  for (let i = 0; i < Math.max(original.length, built.length); i++) {
    if (original[i] !== built[i]) diffOffsets.push(i);
  }
  const shownTarget = relative(process.cwd(), target).replace(/\\/g, '/') || target;
  const record = {
    checkedAt: nowIso(),
    caseDir: caseDir.replace(/\\/g, '/'), base, target: shownTarget,
    baseSha256: sha256(original), editedSha256: sha256(built),
    baseBytes: original.length, editedBytes: built.length,
    changedOffsets: diffOffsets.length,
    firstDiff: diff,
    changes,
    oracleValid: o.ok,
    oracleError,
    oracle
  };
  const outJson = join(outDir, 'mutations');
  ensureDir(outJson);
  fs.writeFileSync(join(outJson, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(record, null, 2) + '\n');
  return { ...record, buffer: built };
}
