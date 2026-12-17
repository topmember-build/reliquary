// Deterministic verification. No model is involved here.
// 1. parse -> JSON round-trip -> build must equal the original bytes for every
//    training file AND every held-out file.
// 2. Every rebuilt file must pass the unmodified original app's validator.
// 3. Static checks reject obvious lookup-table cheating.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureDir, nowIso, readJson, sha256 } from './util.mjs';

export function firstDiff(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

export function caseRoot(caseDir) {
  return resolve(caseDir, '..', '..');
}

export function oracleSpec(caseDir) {
  const root = caseRoot(caseDir);
  const cfg = readJson(join(caseDir, 'case.json'), {});
  const script = resolve(root, cfg.oracle?.script || join('cases', cfg.slug || 'cinder', 'source', 'cinder_oracle.py'));
  return { root, script, python: cfg.oracle?.python || 'python', label: cfg.label || 'original app' };
}

export function runOracle(caseDir, file, mode = 'validate') {
  const { root, script, python } = oracleSpec(caseDir);
  const res = spawnSync(python, [script, mode, file], { cwd: root, encoding: 'utf8', timeout: 30000 });
  return { ok: res.status === 0, status: res.status, stdout: res.stdout || '', stderr: res.stderr || '', error: res.error ? String(res.error.message || res.error) : null };
}

export function oracleInspect(caseDir, file) {
  const r = runOracle(caseDir, file, 'inspect');
  if (!r.ok) throw new Error(`oracle inspect failed: ${r.stderr || r.error || 'unknown'}`);
  return JSON.parse(r.stdout);
}

export function staticChecks(source, corpus) {
  const problems = [];
  if (source.length > 120000) problems.push(`codec source is suspiciously large (${source.length} chars)`);
  for (const f of [...corpus.files, ...corpus.heldout]) {
    const name = f.rel.split('/').pop();
    // A legitimate codec has no reason to mention sample filenames or hashes.
    if (source.includes(f.sha256.slice(0, 16))) problems.push(`codec contains sample hash for ${f.rel}`);
    if (source.includes(name)) problems.push(`codec mentions sample filename ${name}`);
  }
  const longB64 = source.match(/[A-Za-z0-9+/=]{700,}/g) || [];
  if (longB64.length) problems.push(`codec contains ${longB64.length} long base64-like literal(s); possible embedded corpus`);
  if (/\b(eval|Function)\s*\(/.test(source)) problems.push('codec uses eval or Function');
  if (/\b(import|require)\s*\(\s*[^'"]/.test(source)) problems.push('codec uses a dynamic import/require');
  return problems;
}

function pathTokens(path) {
  const tokens = [];
  for (const part of String(path).split('.')) {
    const m = part.match(/^([^\[\]]+)((\[\d+\])*)$/);
    if (!m) throw new Error(`bad path: ${path}`);
    tokens.push(m[1]);
    for (const idx of (m[2].match(/\d+/g) || [])) tokens.push(Number(idx));
  }
  return tokens;
}

function setByPath(obj, path, value) {
  const tokens = pathTokens(path);
  let cur = obj;
  for (let i = 0; i < tokens.length - 1; i++) {
    if (cur[tokens[i]] == null) cur[tokens[i]] = typeof tokens[i + 1] === 'number' ? [] : {};
    cur = cur[tokens[i]];
  }
  cur[tokens[tokens.length - 1]] = value;
  return obj;
}

function findProbeTargets(fields) {
  const targets = { name: null, gold: null, array: null };
  function visit(obj, path, depth, inArray) {
    if (!obj || typeof obj !== 'object' || depth > 6) return;
    if (Array.isArray(obj)) {
      for (const entry of obj) if (entry && typeof entry === 'object' && !Array.isArray(entry)) visit(entry, `${path}[0]`, depth + 1, true);
      return;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k.startsWith('_')) continue;
      const p = path ? `${path}.${k}` : k;
      if (typeof v === 'string' && v.length > 0 && v.length <= 64) {
        if (!targets.name && /^name$/i.test(k)) targets.name = p;
        else if (!targets.name && /(hero|character|player|char|meta).*name/i.test(k)) targets.name = p;
      }
      if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && !inArray) {
        if (!targets.gold && /gold|coins?|currency|money/i.test(k)) targets.gold = p;
      }
      if (Array.isArray(v) && v.length > 0 && v[0] && typeof v[0] === 'object' && !Array.isArray(v[0]) && !inArray) {
        const score = /inventory/i.test(k) ? 4 : /item/i.test(k) ? 3 : /quest/i.test(k) ? 2 : /skill/i.test(k) ? 1 : 0;
        if (!targets.array || score > targets.array.score) targets.array = { path: p, key: k, length: v.length, score };
      }
      if (v && typeof v === 'object' && !Array.isArray(v)) visit(v, p, depth + 1, inArray);
    }
  }
  visit(fields, '', 0, false);
  // Prefer the strongest array candidate.
  return targets;
}

/**
 * Proof by edit: change semantic fields, add an array row, rebuild and ask the
 * untouched original app to validate and read the new file. A codec that copies
 * lengths, counts or checksums instead of recomputing them fails here even when
 * it passes a pure round-trip.
 */
export async function semanticProbe(caseDir, codec, opts = {}) {
  const corpus = readJson(join(caseDir, 'out', 'corpus.json'));
  const samplesDir = join(caseDir, 'samples');
  const tmpDir = join(caseDir, 'out', 'tmp');
  ensureDir(tmpDir);
  const rels = opts.files || [corpus.files[0]?.rel, corpus.heldout[0]?.rel].filter(Boolean);
  const probe = {
    checkedAt: nowIso(),
    ok: false,
    checks: [],
    errors: []
  };
  const edits = {};
  for (const rel of rels) {
    const buf = readFileSync(join(samplesDir, rel));
    let fields, targets, built, arr;
    try {
      fields = JSON.parse(JSON.stringify(codec.parse(buf)));
      targets = findProbeTargets(fields);
      const missing = [];
      if (!targets.name) missing.push('a string field named name (e.g. meta.name)');
      if (!targets.gold) missing.push('an integer field named gold');
      if (!targets.array) missing.push('an array of object records (inventory, quests or skills)');
      if (missing.length) {
        probe.errors.push(`${rel}: semantic probe could not find ${missing.join(', ')} in the parsed fields`);
        probe.checks.push({ file: rel, ok: false, error: 'missing semantic fields', targets });
        continue;
      }
      setByPath(fields, targets.name, 'Wren the Bold');
      setByPath(fields, targets.gold, 777777);
      arr = targets.array.path.split('.').reduce((o, k) => o[k], fields);
      const row = JSON.parse(JSON.stringify(arr[0]));
      // Nudge an obvious quantity on the cloned row so the appended row is not a
      // blind duplicate. Leave enum-like fields (state, flags, rank) alone: they
      // have value domains the original app enforces.
      const qtyKey = Object.keys(row).find((k) => /^(qty|quantity|count)$/i.test(k) && Number.isInteger(row[k]));
      if (qtyKey) row[qtyKey] = 7;
      arr.push(row);
      built = Buffer.from(await codec.build(fields));
    } catch (e) {
      probe.errors.push(`${rel}: semantic edit failed: ${e.name}: ${String(e.message).slice(0, 300)}`);
      probe.checks.push({ file: rel, ok: false, error: String(e.message).slice(0, 300), targets });
      continue;
    }
    const tmp = join(tmpDir, `probe-${rel.replace(/[\\/]/g, '-')}`);
    writeFileSync(tmp, built);
    const valid = runOracle(caseDir, tmp, 'validate');
    let oracle = null;
    if (valid.ok) {
      try { oracle = oracleInspect(caseDir, tmp); } catch (e) { probe.errors.push(`${rel}: oracle inspect failed after semantic edit: ${e.message}`); }
    }
    try { rmSync(tmp, { force: true }); } catch {}
    const diffCount = (() => { let n = 0; for (let i = 0; i < Math.max(buf.length, built.length); i++) if (buf[i] !== built[i]) n++; return n; })();
    const check = {
      file: rel,
      ok: valid.ok,
      edits: { [targets.name]: 'Wren the Bold', [targets.gold]: 777777, [`${targets.array.path}[]`]: `+1 row (${targets.array.length} -> ${arr.length})` },
      changedBytes: diffCount,
      rebuiltBytes: built.length,
      oracleValid: valid.ok,
      oracleError: valid.ok ? null : (valid.stderr || valid.error || 'rejected').trim().slice(0, 300),
      oracleReadout: oracle ? { name: oracle.meta?.name, gold: oracle.meta?.gold } : null
    };
    if (valid.ok && oracle) {
      const nameOk = oracle.meta?.name === 'Wren the Bold';
      const goldOk = oracle.meta?.gold === 777777;
      if (!nameOk || !goldOk) {
        check.ok = false;
        check.error = `oracle read back name=${JSON.stringify(oracle.meta?.name)} gold=${JSON.stringify(oracle.meta?.gold)}; expected "Wren the Bold" and 777777`;
        probe.errors.push(`${rel}: ${check.error}`);
      } else if (targets.array.key && Array.isArray(oracle[targets.array.key]) && oracle[targets.array.key].length !== arr.length) {
        check.ok = false;
        check.error = `oracle read ${oracle[targets.array.key].length} ${targets.array.key} rows; expected ${arr.length}`;
        probe.errors.push(`${rel}: ${check.error}`);
      } else if (diffCount === 0) {
        check.ok = false;
        check.error = 'semantic edits produced no changed bytes';
        probe.errors.push(`${rel}: ${check.error}`);
      }
    } else if (!valid.ok) {
      probe.errors.push(`${rel}: semantic edit was rejected by the original app: ${check.oracleError}`);
    }
    probe.checks.push(check);
  }
  probe.ok = probe.errors.length === 0 && probe.checks.length > 0 && probe.checks.every((c) => c.ok);
  return probe;
}

export async function verifyCodec(caseDir, codecPath, opts = {}) {
  const outDir = join(caseDir, 'out');
  const corpus = readJson(join(outDir, 'corpus.json'));
  if (!corpus) throw new Error('Missing corpus.json; run pack first');
  if (!existsSync(codecPath)) throw new Error(`Missing codec: ${codecPath}`);
  const source = readFileSync(codecPath, 'utf8');
  const tmpDir = join(outDir, 'tmp');
  ensureDir(tmpDir);

  const result = {
    checkedAt: nowIso(),
    codecPath,
    codecSha256: sha256(source),
    codecChars: source.length,
    ok: false,
    train: { total: corpus.files.length, passed: 0 },
    heldout: { total: corpus.heldout.length, passed: 0 },
    oracle: { total: 0, passed: 0 },
    schemaFields: 0,
    errors: [],
    diffs: [],
    staticProblems: []
  };

  result.staticProblems = staticChecks(source, corpus);
  if (result.staticProblems.length) {
    result.errors.push(...result.staticProblems.map((p) => `static check: ${p}`));
  }

  let codec;
  try {
    const url = pathToFileURL(resolve(codecPath)).href + `?v=${Date.now()}`;
    codec = await import(url);
  } catch (e) {
    result.errors.push(`import failed: ${e.name}: ${e.message}`);
    return result;
  }
  if (typeof codec.parse !== 'function') result.errors.push('missing export function parse(buffer)');
  if (typeof codec.build !== 'function') result.errors.push('missing export function build(fields)');
  if (!codec.schema || !Array.isArray(codec.schema.fields)) result.errors.push('missing export const schema = { fields: [...] }');
  else result.schemaFields = codec.schema.fields.length;
  if (result.errors.length) return result;

  const samplesDir = join(caseDir, 'samples');
  const entries = [
    ...corpus.files.map((f) => ({ ...f, split: 'train' })),
    ...corpus.heldout.map((f) => ({ ...f, split: 'heldout' }))
  ];

  for (const f of entries) {
    const buf = readFileSync(join(samplesDir, f.rel));
    try {
      const parsed = codec.parse(buf);
      let clean;
      try {
        clean = JSON.parse(JSON.stringify(parsed));
      } catch (e) {
        result.errors.push(`${f.rel}: parse result is not JSON-serializable: ${e.message}`);
        continue;
      }
      if (clean === null || typeof clean !== 'object') {
        result.errors.push(`${f.rel}: parse must return an object`);
        continue;
      }
      const built = Buffer.from(await codec.build(clean));
      const diffAt = firstDiff(buf, built);
      if (diffAt !== -1) {
        const lo = Math.max(0, diffAt - 4);
        const detail = `${f.rel}: round-trip mismatch at byte ${diffAt} (orig ${buf.length} bytes, built ${built.length} bytes); orig[${lo}..]=${buf.subarray(lo, diffAt + 16).toString('hex')} built[${lo}..]=${built.subarray(lo, diffAt + 16).toString('hex')}`;
        if (result.errors.length < 40) result.errors.push(detail);
        if (result.diffs.length < 12) {
          result.diffs.push({
            file: f.rel, diffAt, origLen: buf.length, builtLen: built.length,
            orig: buf.subarray(Math.max(0, diffAt - 4), diffAt + 12).toString('hex'),
            built: built.subarray(Math.max(0, diffAt - 4), diffAt + 12).toString('hex')
          });
        }
        continue;
      }
      result[f.split].passed++;
      // The rebuilt bytes are byte-identical here, so this validates the file
      // itself with the untouched original app. Mutation calls check edits.
      const tmp = join(tmpDir, `verify-${f.split}-${f.rel.split('/').pop()}`);
      writeFileSync(tmp, built);
      const o = runOracle(caseDir, tmp, 'validate');
      result.oracle.total++;
      if (o.ok) result.oracle.passed++;
      else if (result.errors.length < 40) result.errors.push(`${f.rel}: original app rejected rebuilt file: ${(o.stderr || o.error || '').trim().slice(0, 200)}`);
      try { rmSync(tmp, { force: true }); } catch {}
    } catch (e) {
      let clean;
      try { clean = JSON.parse(JSON.stringify(codec.parse(buf))); } catch {}
      if (result.errors.length < 40) result.errors.push(`${f.rel}: ${e.name}: ${String(e.message).slice(0, 300)}`);
    }
  }

  if (result.errors.length === 0 && result.train.passed === result.train.total && result.heldout.passed === result.heldout.total) {
    const probe = await semanticProbe(caseDir, codec);
    result.mutationProof = probe;
    if (!probe.ok) result.errors.push(...probe.errors.map((e) => `edit probe: ${e}`));
  }
  result.ok = result.errors.length === 0 &&
    result.train.passed === result.train.total &&
    result.heldout.passed === result.heldout.total &&
    result.oracle.total === entries.length &&
    result.oracle.passed === entries.length &&
    result.mutationProof?.ok === true;
  return result;
}

export function printVerification(v) {
  const probe = v.mutationProof ? ` | edit probe ${v.mutationProof.ok ? `PASS (${v.mutationProof.checks.length} files)` : 'FAIL'}` : '';
  console.log(`[verify] train ${v.train.passed}/${v.train.total} | heldout ${v.heldout.passed}/${v.heldout.total} | original app ${v.oracle.passed}/${v.oracle.total} | schema fields ${v.schemaFields}${probe} | ${v.ok ? 'PASS' : 'FAIL'}`);
  if (v.staticProblems?.length) for (const p of v.staticProblems) console.log(`  static: ${p}`);
  for (const e of (v.errors || []).slice(0, 12)) console.log(`  - ${e}`);
}
