// Deterministic verification. No model is involved here.
// 1. parse -> JSON round-trip -> build must equal the original bytes for every
//    training file AND every held-out file.
// 2. The recovered codec runs in a separate child process with a timeout and a
//    stripped environment; static checks fail closed before anything executes.
// 3. The edit probe changes semantic fields, appends a row, rebuilds the file
//    and asks the untouched original app to validate and read the edits back.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openCodec } from './codec-host.mjs';
import { nowIso, readJson, sha256 } from './util.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SAFE_IMPORTS = new Set(['node:buffer', 'node:crypto', 'node:zlib']);

export function firstDiff(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

export function caseRoot() {
  return REPO_ROOT;
}

export function oracleSpec(caseDir) {
  const root = REPO_ROOT;
  const cfg = readJson(join(caseDir, 'case.json'), {});
  const configured = cfg.oracle?.script;
  if (!configured) throw new Error('case.json is missing oracle.script');
  let script = configured;
  if (!isAbsolute(script)) {
    const candidates = [resolve(caseDir, configured), resolve(root, configured)];
    script = candidates.find((p) => existsSync(p)) || candidates[1];
  }
  return {
    root,
    script,
    python: cfg.oracle?.python || 'python',
    explicitPython: !!cfg.oracle?.python,
    label: cfg.label || 'original app'
  };
}

export function runOracle(caseDir, file, mode = 'validate') {
  const spec = oracleSpec(caseDir);
  const commands = spec.explicitPython ? [[spec.python, []]] : [['python', []], ['python3', []], ['py', []]];
  let lastError = '';
  for (const [cmd, prefixArgs] of commands) {
    const res = spawnSync(cmd, [...prefixArgs, spec.script, mode, file], { cwd: spec.root, encoding: 'utf8', timeout: 30000 });
    if (res.error && res.error.code === 'ENOENT') { lastError = `${cmd} not found`; continue; }
    return {
      ok: res.status === 0,
      status: res.status,
      stdout: res.stdout || '',
      stderr: res.stderr || '',
      error: res.error ? String(res.error.message || res.error) : null
    };
  }
  return { ok: false, status: null, stdout: '', stderr: '', error: `could not start oracle: ${lastError}` };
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
  if (/(?:-?\d{1,3}\s*,\s*){399,}/.test(source)) problems.push('codec contains a large numeric lookup table; possible embedded corpus');
  if ((source.match(/\\x[0-9a-fA-F]{2}/g) || []).length > 300) problems.push('codec contains a large escaped byte blob; possible embedded corpus');
  let literalChars = 0;
  for (const m of source.matchAll(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g)) literalChars += m[0].length;
  if (literalChars > 8000) problems.push(`codec contains ${literalChars} chars of string literals; possible embedded corpus`);

  if (/\b(eval|Function)\s*\(/.test(source)) problems.push('codec uses eval or Function');
  if (/\bimport\s*\(/.test(source)) problems.push('codec uses a dynamic import');
  if (/\brequire\s*\(/.test(source)) problems.push('codec uses require');
  if (/\bimport\.meta\b/.test(source)) problems.push('codec uses import.meta');
  for (const m of source.matchAll(/\bimport\s+(?:[^'"`;]*?\bfrom\s+)?['"]([^'"]+)['"]/g)) {
    if (!SAFE_IMPORTS.has(m[1])) problems.push(`codec imports disallowed module ${m[1]}`);
  }
  for (const m of source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)) {
    if (!SAFE_IMPORTS.has(m[1]) && !problems.some((p) => p.includes(m[1]))) problems.push(`codec imports disallowed module ${m[1]}`);
  }
  if (/\bprocess\s*[.[]/.test(source)) problems.push('codec accesses process');
  if (/\bglobalThis\b/.test(source)) problems.push('codec accesses globalThis');
  if (/\bfetch\s*\(/.test(source)) problems.push('codec calls fetch');
  if (/\bWebAssembly\b/.test(source)) problems.push('codec uses WebAssembly');
  if (/\bnew\s+Worker\b/.test(source)) problems.push('codec uses Worker');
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

function getByPath(obj, path) {
  let cur = obj;
  for (const k of pathTokens(path)) {
    if (cur == null) return undefined;
    cur = cur[k];
  }
  return cur;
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

function schemaPathState(fields, path) {
  const p = String(path);
  try {
    const norm = p.replace(/\[\]/g, '[0]');
    if (getByPath(fields, norm) !== undefined) return 'resolved';
    if (!p.includes('[]')) return 'missing';
    const prefix = p.slice(0, p.indexOf('[]'));
    return getByPath(fields, prefix) === undefined ? 'missing' : 'deferred';
  } catch {
    return 'missing';
  }
}

export function findProbeTargets(fields) {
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
      if (typeof v === 'string' && v.length > 0 && v.length <= 64 && !inArray) {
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
  return targets;
}

function missingTargets(targets) {
  const missing = [];
  if (!targets.name) missing.push('a string field named name (e.g. meta.name)');
  if (!targets.gold) missing.push('an integer field named gold');
  if (!targets.array) missing.push('an array of object records (inventory, quests or skills)');
  return missing;
}

/**
 * Proof by edit: change semantic fields, add an array row, rebuild and ask the
 * untouched original app to validate and read the new file. A codec that copies
 * lengths, counts or checksums instead of recomputing them fails here even when
 * it passes a pure round-trip.
 */
export async function semanticProbe(caseDir, codec, opts = {}) {
  const corpus = readJson(join(caseDir, 'out', 'corpus.json'));
  if (!corpus) throw new Error('Missing corpus.json; run pack first');
  const samplesDir = join(caseDir, 'samples');
  const probe = {
    checkedAt: nowIso(),
    ok: false,
    checks: [],
    errors: []
  };

  const groups = opts.files
    ? [{ rels: opts.files, label: null }]
    : [
        { rels: (corpus.files || []).map((f) => f.rel), label: 'train' },
        { rels: (corpus.heldout || []).map((f) => f.rel), label: 'heldout' }
      ].filter((g) => g.rels.length);

  const tmpDir = mkdtempSync(join(tmpdir(), 'reliquary-probe-'));
  try {
    for (const group of groups) {
      let chosen = null;
      let firstTried = null;
      for (const rel of group.rels) {
        let buf;
        let fields;
        try {
          buf = readFileSync(join(samplesDir, rel));
          fields = JSON.parse(JSON.stringify(await codec.parse(buf)));
        } catch (e) {
          probe.errors.push(`${rel}: semantic probe could not parse sample: ${e.name}: ${String(e.message).slice(0, 300)}`);
          probe.checks.push({ file: rel, ok: false, error: String(e.message).slice(0, 300) });
          firstTried = null;
          break;
        }
        const targets = findProbeTargets(fields);
        const candidate = { rel, buf, fields, targets };
        if (!firstTried) firstTried = candidate;
        if (missingTargets(targets).length === 0) { chosen = candidate; break; }
      }
      if (!chosen) {
        if (firstTried) {
          const missing = missingTargets(firstTried.targets);
          probe.errors.push(`${firstTried.rel}: semantic probe could not find ${missing.join(', ')} in the parsed fields`);
          probe.checks.push({ file: firstTried.rel, ok: false, error: 'missing semantic fields', targets: firstTried.targets });
        }
        continue;
      }
      const { rel, buf, targets } = chosen;
      const fields = JSON.parse(JSON.stringify(chosen.fields));
      let built, arr, qtyKey = null, targetsOut = targets;
      try {
        setByPath(fields, targets.name, 'Wren the Bold');
        setByPath(fields, targets.gold, 777777);
        arr = targets.array.path.split('.').reduce((o, k) => o[k], fields);
        const row = JSON.parse(JSON.stringify(arr[0]));
        // Nudge an obvious quantity on the cloned row so the appended row is not a
        // blind duplicate. Leave enum-like fields (state, flags, rank) alone: they
        // have value domains the original app enforces.
        qtyKey = Object.keys(row).find((k) => /^(qty|quantity|count)$/i.test(k) && Number.isInteger(row[k]));
        if (qtyKey) row[qtyKey] = 7;
        arr.push(row);
        built = Buffer.from(await codec.build(fields));
      } catch (e) {
        probe.errors.push(`${rel}: semantic edit failed: ${e.name}: ${String(e.message).slice(0, 300)}`);
        probe.checks.push({ file: rel, ok: false, error: String(e.message).slice(0, 300), targets: targetsOut });
        continue;
      }
      const tmp = join(tmpDir, `probe-${rel.replace(/[\\/]/g, '-')}`);
      writeFileSync(tmp, built);
      const valid = runOracle(caseDir, tmp, 'validate');
      let oracle = null;
      let oracleReadoutError = null;
      if (valid.ok) {
        try { oracle = oracleInspect(caseDir, tmp); }
        catch (e) {
          oracleReadoutError = String(e.message || e).slice(0, 300);
          probe.errors.push(`${rel}: oracle inspect failed after semantic edit: ${oracleReadoutError}`);
        }
      }
      try { rmSync(tmp, { force: true }); } catch {}
      const diffCount = (() => { let n = 0; for (let i = 0; i < Math.max(buf.length, built.length); i++) if (buf[i] !== built[i]) n++; return n; })();
      const expectedLen = arr.length;
      const check = {
        file: rel,
        ok: false,
        edits: { [targets.name]: 'Wren the Bold', [targets.gold]: 777777, [`${targets.array.path}[]`]: `+1 row (${targets.array.length} -> ${arr.length})` },
        changedBytes: diffCount,
        rebuiltBytes: built.length,
        oracleValid: valid.ok,
        oracleError: valid.ok ? null : (valid.stderr || valid.error || 'rejected').trim().slice(0, 300),
        oracleReadoutError,
        oracleReadout: oracle ? { name: oracle.meta?.name, gold: oracle.meta?.gold } : null
      };

      if (!valid.ok) {
        probe.errors.push(`${rel}: semantic edit was rejected by the original app: ${check.oracleError}`);
      } else if (!oracle) {
        check.error = oracleReadoutError ? `original app accepted the edit but the readout failed: ${oracleReadoutError}` : 'original app accepted the edit but returned no readout';
        probe.errors.push(`${rel}: ${check.error}`);
      } else {
        check.ok = true;
        const nameOk = oracle.meta?.name === 'Wren the Bold';
        const goldOk = oracle.meta?.gold === 777777;
        if (!nameOk || !goldOk) {
          check.ok = false;
          check.error = `oracle read back name=${JSON.stringify(oracle.meta?.name)} gold=${JSON.stringify(oracle.meta?.gold)}; expected "Wren the Bold" and 777777`;
          probe.errors.push(`${rel}: ${check.error}`);
        }
        let foundKey = null;
        let oracleArr = null;
        if (targets.array.key && Array.isArray(oracle[targets.array.key])) {
          foundKey = targets.array.key;
          oracleArr = oracle[targets.array.key];
        } else {
          for (const [k, v] of Object.entries(oracle)) {
            if (!Array.isArray(v) || !v.length || !v[0] || typeof v[0] !== 'object') continue;
            const last = v[v.length - 1] || {};
            const qtyMatches = !qtyKey || qtyKey !== 'qty' || !Object.prototype.hasOwnProperty.call(last, 'qty') || last.qty === 7;
            if (v.length === expectedLen && qtyMatches) { foundKey = k; oracleArr = v; break; }
          }
        }
        if (!oracleArr) {
          check.ok = false;
          check.error = `oracle readout does not expose an array matching the appended ${targets.array.key} row`;
          probe.errors.push(`${rel}: ${check.error}`);
        } else {
          check.oracleReadout.array = { key: foundKey, length: oracleArr.length, expected: expectedLen };
          if (oracleArr.length !== expectedLen) {
            check.ok = false;
            check.error = `oracle read ${oracleArr.length} ${foundKey} rows; expected ${expectedLen}`;
            probe.errors.push(`${rel}: ${check.error}`);
          } else if (qtyKey && oracleArr.length && Object.prototype.hasOwnProperty.call(oracleArr[oracleArr.length - 1] || {}, qtyKey)) {
            const lastQty = oracleArr[oracleArr.length - 1][qtyKey];
            check.oracleReadout.array.lastRowQty = lastQty;
            if (lastQty !== 7) {
              check.ok = false;
              check.error = `oracle read appended row ${qtyKey}=${JSON.stringify(lastQty)}; expected 7`;
              probe.errors.push(`${rel}: ${check.error}`);
            }
          } else if (!qtyKey && oracleArr.length > 1) {
            if (JSON.stringify(oracleArr[oracleArr.length - 1]) !== JSON.stringify(oracleArr[0])) {
              check.ok = false;
              check.error = `oracle read the appended ${foundKey} row differently from the source row`;
              probe.errors.push(`${rel}: ${check.error}`);
            }
          }
        }
        if (check.ok && diffCount === 0) {
          check.ok = false;
          check.error = 'semantic edits produced no changed bytes';
          probe.errors.push(`${rel}: ${check.error}`);
        }
      }
      probe.checks.push(check);
    }
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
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

  const result = {
    checkedAt: nowIso(),
    codecPath: String(codecPath).replace(/\\/g, '/'),
    codecSha256: sha256(source),
    codecChars: source.length,
    ok: false,
    train: { total: (corpus.files || []).length, passed: 0 },
    heldout: { total: (corpus.heldout || []).length, passed: 0 },
    oracle: { total: 0, passed: 0 },
    schemaFields: 0,
    errors: [],
    diffs: [],
    staticProblems: []
  };

  result.staticProblems = staticChecks(source, corpus);
  if (result.staticProblems.length) {
    result.errors.push(...result.staticProblems.map((p) => `static check: ${p}`));
    return result;
  }
  if (!result.train.total) result.errors.push('corpus has no training files; run pack first');
  if (!result.heldout.total) result.errors.push('corpus has no held-out files; nothing would test generalisation');
  if (result.errors.length) return result;

  let codec;
  try {
    codec = await openCodec(resolve(codecPath), { timeoutMs: opts.codecTimeoutMs || 30000 });
  } catch (e) {
    result.errors.push(`codec failed to load: ${e.name}: ${String(e.message || e).slice(0, 300)}`);
    return result;
  }

  let verifyDir = null;
  try {
    if (!codec.hasParse) result.errors.push('missing export function parse(buffer)');
    if (!codec.hasBuild) result.errors.push('missing export function build(fields)');
    const schemaFields = codec.schema && Array.isArray(codec.schema.fields) ? codec.schema.fields : null;
    let unresolved = new Map();
    if (!schemaFields) result.errors.push('missing export const schema = { fields: [...] }');
    else {
      result.schemaFields = schemaFields.length;
      if (!schemaFields.length) result.errors.push('schema.fields is empty');
      for (const f of schemaFields) {
        const p = f && typeof f.path === 'string' ? f.path.trim() : '';
        if (!p) { result.errors.push('schema field is missing a path'); continue; }
        try { pathTokens(p.replace(/\[\]/g, '[0]')); } catch { result.errors.push(`schema field has an invalid path: ${p}`); continue; }
        unresolved.set(p, true);
      }
    }
    if (result.errors.length) return result;

    const samplesDir = join(caseDir, 'samples');
    verifyDir = mkdtempSync(join(tmpdir(), 'reliquary-verify-'));
    const entries = [
      ...corpus.files.map((f) => ({ ...f, split: 'train' })),
      ...corpus.heldout.map((f) => ({ ...f, split: 'heldout' }))
    ];

    for (const f of entries) {
      try {
        const buf = readFileSync(join(samplesDir, f.rel));
        const parsed = await codec.parse(buf);
        let clean;
        try { clean = JSON.parse(JSON.stringify(parsed)); }
        catch (e) {
          result.errors.push(`${f.rel}: parse result is not JSON-serializable: ${e.message}`);
          continue;
        }
        if (clean === null || typeof clean !== 'object') {
          result.errors.push(`${f.rel}: parse must return an object`);
          continue;
        }
        for (const p of unresolved.keys()) {
          if (schemaPathState(clean, p) === 'resolved') unresolved.delete(p);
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
        // built equals buf byte-for-byte here, so this validates the file itself
        // with the untouched original app. The edit probe below tests writer output.
        const tmp = join(verifyDir, `verify-${f.split}-${f.rel.replace(/[\\/]/g, '-')}`);
        writeFileSync(tmp, built);
        const o = runOracle(caseDir, tmp, 'validate');
        result.oracle.total++;
        if (o.ok) result.oracle.passed++;
        else if (result.errors.length < 40) result.errors.push(`${f.rel}: original app rejected rebuilt file: ${(o.stderr || o.error || '').trim().slice(0, 200)}`);
      } catch (e) {
        if (result.errors.length < 40) result.errors.push(`${f.rel}: ${e.name}: ${String(e.message).slice(0, 300)}`);
      }
    }

    for (const p of unresolved.keys()) result.errors.push(`schema field path does not resolve in any parsed file: ${p}`);
    if (result.errors.length > 0) result.errors.splice(40);

    if (result.errors.length === 0 &&
        result.train.total > 0 && result.train.passed === result.train.total &&
        result.heldout.total > 0 && result.heldout.passed === result.heldout.total &&
        result.oracle.total === entries.length && result.oracle.passed === entries.length) {
      const probe = await semanticProbe(caseDir, codec);
      result.mutationProof = probe;
      if (!probe.ok) result.errors.push(...probe.errors.map((e) => `edit probe: ${e}`));
    }
  } finally {
    try { await codec.close(); } catch {}
    if (verifyDir) { try { rmSync(verifyDir, { recursive: true, force: true }); } catch {} }
  }

  result.ok = result.errors.length === 0 &&
    result.train.total > 0 && result.train.passed === result.train.total &&
    result.heldout.total > 0 && result.heldout.passed === result.heldout.total &&
    result.oracle.total > 0 && result.oracle.passed === result.oracle.total &&
    result.schemaFields > 0 &&
    result.mutationProof?.ok === true;
  return result;
}

export function printVerification(v) {
  const probe = v.mutationProof ? ` | edit probe ${v.mutationProof.ok ? `PASS (${v.mutationProof.checks.length} files)` : 'FAIL'}` : '';
  console.log(`[verify] train ${v.train.passed}/${v.train.total} | heldout ${v.heldout.passed}/${v.heldout.total} | original app ${v.oracle.passed}/${v.oracle.total} | schema fields ${v.schemaFields}${probe} | ${v.ok ? 'PASS' : 'FAIL'}`);
  if (v.staticProblems?.length) for (const p of v.staticProblems) console.log(`  static: ${p}`);
  for (const e of (v.errors || []).slice(0, 12)) console.log(`  - ${e}`);
}
