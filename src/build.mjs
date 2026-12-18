// Foreman + deterministic repair loop. Writes out/<case>/codec.mjs and proves it.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { callSavant } from './savant.mjs';
import { FOREMAN_SCHEMA, REPAIR_SCHEMA } from './schemas.mjs';
import { FOREMAN_SYSTEM, REPAIR_SYSTEM, SCOUTS, foremanUserPrompt, repairUserPrompt } from './prompts.mjs';
import { ensureDir, estimateTokens, fmtInt, nowIso, parseArgs, parseIntOption, readJson, sha256, writeJson, writeText } from './util.mjs';
import { printVerification, verifyCodec } from './verify.mjs';

function usageTotal(usage) {
  if (!usage) return 0;
  return Number(usage.total_tokens ?? ((usage.prompt_tokens || 0) + (usage.completion_tokens || 0))) || 0;
}

function saveReceipt(path, res, extra = {}) {
  const { raw: _raw, ...rest } = res;
  writeJson(path, { ...extra, ...rest, savedAt: nowIso() });
}

const normalizeCodecText = (code) => String(code).trim() + '\n';

export async function runBuild(caseDir, opts = {}) {
  const outDir = join(caseDir, 'out');
  const packText = readFileSync(join(outDir, 'pack.txt'), 'utf8');
  const corpus = readJson(join(outDir, 'corpus.json'));
  if (!corpus) throw new Error('Missing corpus.json; run pack first');
  const maxRepairs = parseIntOption('repairs', opts.repairs, 3, 0);
  const maxTokens = parseIntOption('max-tokens', opts.maxTokens, 80000, 1);
  const reports = [];
  for (const s of SCOUTS) {
    const p = join(outDir, 'scouts', `${s.id}.json`);
    if (!existsSync(p)) throw new Error(`Missing scout report ${s.id}; run "swarm" first (or --only may have skipped it)`);
    reports.push({ scout: s.id, title: s.title, json: readJson(p) });
  }
  ensureDir(join(outDir, 'attempts'));
  const codecPath = join(outDir, 'codec.mjs');
  const packSha = sha256(packText);
  const started = nowIso();
  const receipts = [];
  let totalUsage = 0;

  // Resume support: the Foreman call is the expensive one, and a repair call can
  // die on a network reset after ten minutes of reasoning. Every completed model
  // output is already saved under attempts/ and runs/, so --resume restores the
  // latest saved codec and continues from there instead of paying for it again.
  const roundPath = (n) => join(outDir, 'attempts', `round-${n}.codec.mjs`);
  let resumeRound = 0;
  let foreman;
  if (opts.resume && existsSync(join(outDir, 'foreman.json')) && existsSync(roundPath(0))) {
    const foremanSaved = readJson(join(outDir, 'foreman.json'));
    const foremanReceipt = readJson(join(outDir, 'runs', 'foreman.receipt.json'), null);
    const savedPack = foremanSaved?.packSha256 ?? foremanReceipt?.packSha256 ?? null;
    if (savedPack && savedPack !== packSha) {
      throw new Error('saved foreman output was built from a different corpus pack; remove out/attempts and out/foreman.json or run without --resume');
    }
    const savedRounds = readdirSync(join(outDir, 'attempts'))
      .map((f) => /^round-(\d+)\.codec\.mjs$/.exec(f))
      .filter(Boolean)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
    resumeRound = savedRounds[savedRounds.length - 1] ?? 0;
    for (let i = 1; i <= resumeRound; i++) {
      const r = readJson(join(outDir, 'runs', `repair-${i}.receipt.json`), null);
      if (r?.packSha256 && r.packSha256 !== packSha) {
        throw new Error(`saved repair-${i} output was built from a different corpus pack; remove out/attempts or run without --resume`);
      }
    }
    foreman = foremanSaved;
    writeText(codecPath, normalizeCodecText(readFileSync(roundPath(resumeRound), 'utf8')));
    const savedReceipts = [['foreman', 'foreman'], ...Array.from({ length: resumeRound }, (_, i) => [`repair-${i + 1}`, `repair-${i + 1}`])];
    for (const [role, file] of savedReceipts) {
      const r = readJson(join(outDir, 'runs', `${file}.receipt.json`), null);
      if (r) totalUsage += usageTotal(r.usage);
      receipts.push({ role, ms: r?.ms ?? null, usage: r?.usage ?? null, resumed: true, ...(r ? {} : { receiptMissing: true }) });
    }
    console.log(`[resume] reusing foreman output and ${resumeRound} saved repair round(s); calling from repair ${resumeRound + 1}`);
  } else {
    const foremanUser = foremanUserPrompt(reports, packText);
    console.log(`[foreman] request ~${fmtInt(estimateTokens(foremanUser))} est tokens, output cap ${maxTokens} ...`);
    const foremanRes = await callSavant({
      system: FOREMAN_SYSTEM,
      user: foremanUser,
      schema: FOREMAN_SCHEMA,
      schemaName: 'reliquary_foreman',
      model: opts.model,
      apiKey: opts.apiKey,
      effort: opts.effort || 'high',
      maxTokens,
      promptCacheKey: `reliquary:${corpus.case}:${packSha.slice(0, 16)}:foreman:v1`,
      maxAttempts: 10,
      onProgress: (p) => console.log(`[foreman] ${Math.round(p.elapsedMs / 1000)}s content=${p.contentChars} reasoning=${p.reasoningChars}`),
      onAttempt: (a) => { if (a.retryInMs) console.log(`[foreman] retry in ${a.retryInMs}ms: ${a.error || a.status || ''}`); }
    });
    if (!foremanRes.json) {
      writeText(join(outDir, 'foreman.raw.txt'), foremanRes.content || '');
      throw new Error(`foreman response was not valid JSON (finish=${foremanRes.finishReason}, chars=${(foremanRes.content || '').length})`);
    }
    if (typeof foremanRes.json.codec_code !== 'string' || !foremanRes.json.codec_code.trim() || !Array.isArray(foremanRes.json.fields)) {
      writeText(join(outDir, 'foreman.raw.txt'), foremanRes.content || '');
      throw new Error('foreman response JSON is missing codec_code or fields; raw text saved');
    }
    totalUsage += usageTotal(foremanRes.usage);
    foreman = foremanRes.json;
    const codecText = normalizeCodecText(foreman.codec_code);
    saveReceipt(join(outDir, 'runs', 'foreman.receipt.json'), foremanRes, {
      role: 'foreman', packSha256: packSha, userPromptSha256: sha256(foremanUser), sourceFilesIncluded: false,
      outputMeta: { format_name: foreman.format_name, summary: foreman.summary, format_notes: foreman.format_notes, fields: foreman.fields, self_check: foreman.self_check }
    });
    writeJson(join(outDir, 'foreman.json'), {
      format_name: foreman.format_name, summary: foreman.summary, format_notes: foreman.format_notes,
      fields: foreman.fields, self_check: foreman.self_check,
      codecSha256: sha256(codecText), packSha256: packSha
    });
    writeText(roundPath(0), codecText);
    writeText(codecPath, codecText);
    console.log(`[foreman] ${foreman.format_name}: ${foreman.fields.length} fields, codec ${codecText.length} chars in ${(foremanRes.ms / 1000).toFixed(1)}s`);
    receipts.push({ role: 'foreman', ms: foremanRes.ms, usage: foremanRes.usage });
  }

  const checkpoint = (v) => writeJson(join(outDir, 'verification.json'), v);
  let verification = await verifyCodec(caseDir, codecPath);
  checkpoint(verification);
  printVerification(verification);

  let round = resumeRound;
  while (!verification.ok && round < maxRepairs) {
    round++;
    const errors = verification.errors.length ? verification.errors : ['verifier returned not ok without details'];
    const roundEffort = round === 1 ? (opts.effort || 'high') : (opts['repair-effort'] || opts.effort || 'high');
    const repairUser = repairUserPrompt({ codecCode: readFileSync(codecPath, 'utf8'), errors, packText, attempt: round, maxAttempts: maxRepairs });
    console.log(`[repair ${round}/${maxRepairs}] request ~${fmtInt(estimateTokens(repairUser))} est tokens (${errors.length} errors), effort ${roundEffort} ...`);
    const r = await callSavant({
      system: REPAIR_SYSTEM,
      user: repairUser,
      schema: REPAIR_SCHEMA,
      schemaName: 'reliquary_repair',
      model: opts.model,
      apiKey: opts.apiKey,
      effort: roundEffort,
      maxTokens,
      promptCacheKey: `reliquary:${corpus.case}:${packSha.slice(0, 16)}:repair:${round}:v1`,
      maxAttempts: 10,
      onProgress: (p) => console.log(`[repair ${round}] ${Math.round(p.elapsedMs / 1000)}s content=${p.contentChars} reasoning=${p.reasoningChars}`),
      onAttempt: (a) => { if (a.retryInMs) console.log(`[repair ${round}] retry in ${a.retryInMs}ms: ${a.error || a.status || ''}`); }
    });
    if (!r.json) {
      writeText(join(outDir, `repair-${round}.raw.txt`), r.content || '');
      throw new Error(`repair ${round} response was not valid JSON (finish=${r.finishReason}, chars=${(r.content || '').length})`);
    }
    if (typeof r.json.codec_code !== 'string' || !r.json.codec_code.trim()) {
      writeText(join(outDir, `repair-${round}.raw.txt`), r.content || '');
      throw new Error(`repair ${round} response JSON is missing codec_code; raw text saved`);
    }
    totalUsage += usageTotal(r.usage);
    const codecText = normalizeCodecText(r.json.codec_code);
    saveReceipt(join(outDir, 'runs', `repair-${round}.receipt.json`), r, {
      role: `repair-${round}`, packSha256: packSha, userPromptSha256: sha256(repairUser), sourceFilesIncluded: false,
      effort: roundEffort, diagnosis: r.json.diagnosis, changes: r.json.changes, errorsGiven: errors, priorVerification: verification
    });
    writeJson(join(outDir, 'repair', `round-${round}.json`), { diagnosis: r.json.diagnosis, changes: r.json.changes, codecSha256: sha256(codecText) });
    writeText(roundPath(round), codecText);
    writeText(codecPath, codecText);
    console.log(`[repair ${round}] ${r.json.diagnosis}`);
    verification = await verifyCodec(caseDir, codecPath);
    checkpoint(verification);
    printVerification(verification);
    receipts.push({ role: `repair-${round}`, ms: r.ms, usage: r.usage });
  }

  writeJson(join(outDir, 'verification.json'), verification);
  const summary = {
    case: corpus.case,
    startedAt: started,
    finishedAt: nowIso(),
    ok: verification.ok,
    rounds: receipts.length,
    finalRound: round,
    formatStage: round > 0 ? `foreman round-0 notes; final codec is repair round ${round}` : 'foreman round 0',
    codecSha256: verification.codecSha256,
    verification,
    format: readJson(join(outDir, 'foreman.json'), null),
    usage: { totalTokens: totalUsage, calls: receipts.map((x) => ({ role: x.role, ms: x.ms, usage: x.usage, ...(x.resumed ? { resumed: true } : {}) })) }
  };
  writeJson(join(outDir, 'build-summary.json'), summary);
  console.log(`[build] ${verification.ok ? 'PASS' : 'FAIL'} after ${receipts.length} model call(s), ${fmtInt(totalUsage)} tokens, ${((Date.now() - Date.parse(started)) / 1000).toFixed(0)}s`);
  return summary;
}

if (process.argv[1] && process.argv[1].endsWith('build.mjs')) {
  const args = parseArgs(process.argv.slice(2));
  const caseDir = args._[0];
  if (!caseDir) {
    console.error('usage: node src/build.mjs <caseDir> [--resume] [--repairs 3] [--max-tokens 80000] [--effort high] [--repair-effort high] [--model subq-savant-1.4]');
    process.exit(2);
  }
  runBuild(caseDir, { ...args, maxTokens: args['max-tokens'] }).catch((e) => {
    console.error('[build] failed:', e.message);
    process.exit(1);
  });
}
