// Mutation: parse a sample, change fields by path, rebuild, and hand the new
// file to the untouched original app. A pure round-trip can be faked with a
// pass-through; an accepted edit cannot.
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { openCodec } from './codec-host.mjs';
import { ensureDir, nowIso, sha256 } from './util.mjs';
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

const INTEGER_TYPES = {
  u8: [0, 255], u16: [0, 65535], u32: [0, 4294967295], u64: [0, Number.MAX_SAFE_INTEGER],
  i8: [-128, 127], i16: [-32768, 32767], i32: [-2147483648, 2147483647]
};
const FLOAT_TYPES = new Set(['float', 'double', 'f32', 'f64', 'number']);

export function schemaFieldFor(schema, path) {
  const norm = String(path).replace(/\[\d+\]/g, '[]');
  const fields = schema?.fields || [];
  return fields.find((f) => f && typeof f.path === 'string' && f.path.replace(/\[\d+\]/g, '[]') === norm) || null;
}

export function coerceForSchemaField(field, raw) {
  const s = String(raw);
  const type = String(field?.type || '').toLowerCase();
  if (type === 'string' || type === 'base64' || type === 'bytes' || type === 'blob') return s;
  if (type === 'bool' || type === 'boolean') {
    if (s === 'true') return true;
    if (s === 'false') return false;
    throw new Error(`expected true or false for ${field.path}, got: ${s}`);
  }
  if (Object.prototype.hasOwnProperty.call(INTEGER_TYPES, type)) {
    const t = s.trim();
    if (!/^-?\d+$/.test(t)) throw new Error(`expected an integer for ${field.path} (${type}), got: ${s}`);
    const n = Number(t);
    const [lo, hi] = INTEGER_TYPES[type];
    if (!Number.isSafeInteger(n) || n < lo || n > hi) throw new Error(`${field.path} (${type}) must be between ${lo} and ${hi}, got: ${s}`);
    return n;
  }
  if (FLOAT_TYPES.has(type)) {
    const t = s.trim();
    if (t === '' || !Number.isFinite(Number(t))) throw new Error(`expected a number for ${field.path} (${type}), got: ${s}`);
    return Number(t);
  }
  return coerceValue(raw);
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

export async function loadCodec(caseDir, opts = {}) {
  const p = join(caseDir, 'out', 'codec.mjs');
  if (!existsSync(p)) throw new Error('Missing out/<case>/codec.mjs; run build first');
  return openCodec(resolve(p), opts);
}

export function sampleBuffer(caseDir, rel) {
  const safe = String(rel).replace(/\\/g, '/');
  const m = /^(train|heldout)\/([^/\\\0]+)$/.exec(safe);
  if (!m) throw new Error(`invalid sample reference: ${rel}`);
  const name = m[2];
  if (name === '.' || name === '..') throw new Error(`invalid sample reference: ${rel}`);
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(name)) throw new Error(`invalid sample reference: ${rel}`);
  const samplesRoot = resolve(caseDir, 'samples');
  const p = resolve(samplesRoot, m[1], name);
  const relToRoot = relative(samplesRoot, p);
  if (relToRoot.startsWith('..') || isAbsolute(relToRoot)) throw new Error(`invalid sample reference: ${rel}`);
  let st;
  try { st = statSync(p); } catch { throw new Error(`sample not found: ${rel}`); }
  if (!st.isFile()) throw new Error(`sample not found: ${rel}`);
  return readFileSync(p);
}

export async function mutateFile(caseDir, { base, sets = [], outFile = null }) {
  if (!sets.length) throw new Error('at least one --set path=value is required');
  const codec = await loadCodec(caseDir);
  try {
    const original = sampleBuffer(caseDir, base);
    const fields = JSON.parse(JSON.stringify(await codec.parse(original)));
    const changes = [];
    for (const [path, rawValue] of sets) {
      const field = schemaFieldFor(codec.schema, path);
      if (!field) throw new Error(`field path is not in the recovered schema: ${path}`);
      const before = getPath(fields, path);
      if (before === undefined) throw new Error(`field is not present in ${base}: ${path}`);
      const value = typeof rawValue === 'string' ? coerceForSchemaField(field, rawValue) : rawValue;
      setPath(fields, path, value);
      changes.push({ path, before, requested: value });
    }
    const built = Buffer.from(await codec.build(fields));
    const reparsed = JSON.parse(JSON.stringify(await codec.parse(built)));
    for (const c of changes) {
      const actual = getPath(reparsed, c.path);
      if (JSON.stringify(actual) !== JSON.stringify(c.requested)) {
        throw new Error(`edit did not survive the rebuild: ${c.path} requested ${JSON.stringify(c.requested)}, rebuilt file parses as ${JSON.stringify(actual)}`);
      }
      c.after = actual;
      delete c.requested;
    }
    const diffOffsets = [];
    for (let i = 0; i < Math.max(original.length, built.length); i++) {
      if (original[i] !== built[i]) diffOffsets.push(i);
    }
    if (diffOffsets.length === 0) throw new Error('edits produced no byte changes; the requested values match the original file');

    const outDir = join(caseDir, 'out');
    const ext = extname(base) || '.bin';
    const defaultName = `${base.replace(/[\\/]/g, '-').replace(/\.[^.]+$/, '')}-edited${ext}`;
    const target = outFile ? resolve(outFile) : join(outDir, 'mutated', defaultName);
    ensureDir(resolve(target, '..'));
    writeFileSync(target, built);

    const o = runOracle(caseDir, target, 'validate');
    let oracle = null;
    let oracleError = null;
    if (o.ok) {
      try { oracle = oracleInspect(caseDir, target); } catch (e) { oracleError = e.message; }
    } else {
      oracleError = (o.stderr || o.error || 'rejected').trim();
    }
    const diff = firstDiff(original, built);
    const shownTarget = relative(process.cwd(), target).replace(/\\/g, '/') || target;
    const shownCase = relative(process.cwd(), resolve(caseDir)).replace(/\\/g, '/') || '.';
    const record = {
      checkedAt: nowIso(),
      caseDir: shownCase, base, target: shownTarget,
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
    writeFileSync(join(outJson, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(record, null, 2) + '\n');
    return { ...record, buffer: built };
  } finally {
    try { await codec.close(); } catch {}
  }
}
