#!/usr/bin/env node
// Reliquary CLI. All commands take a case directory, e.g. cases/cinder.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { packCase } from './pack.mjs';
import { runScouts } from './swarm.mjs';
import { runBuild } from './build.mjs';
import { printVerification, runOracle, verifyCodec } from './verify.mjs';
import { loadCodec, mutateFile, parseSetArg, sampleBuffer } from './mutate.mjs';
import { startInspector } from './inspector.mjs';
import { fmtInt, nowIso, parseArgs, readJson, sha256, writeJson, writeText } from './util.mjs';

const HELP = `Reliquary: recover a file format from artifacts alone.

Usage: node src/cli.mjs <command> <caseDir> [options]

  pack      <caseDir>                       Build the whole-corpus hexdump pack
  swarm     <caseDir> [--resume] [--concurrency 1] [--only id,id]
                                            [--model subq-savant-1.4] [--effort high] [--max-tokens 80000]
                                            Run five Savant scouts over the full corpus
  build     <caseDir> [--resume] [--repairs 3] [--max-tokens 80000]
                                            [--effort high] [--repair-effort high] [--model subq-savant-1.4]
                                            Foreman writes codec.mjs; deterministic repair loop
  verify    <caseDir> [--codec path]        Round-trip train + heldout and run the original app
                                            (writes out/verification.json unless --codec is given)
  inspect   <caseDir> <sampleRel>           Parse a sample with the recovered codec
  oracle    <caseDir> <file>                Run the original app's inspector on a file
  mutate    <caseDir> --base train/000.cind --set path=value [--set ...] [--out file]
                                            Edit a schema field, rebuild, validate with the original app
  report    <caseDir>                       Write <caseDir>/out/REPORT.md summary
  inspector <caseDir> [--port 4180]         Open the visual inspector server
`;

const COMMANDS = new Set(['pack', 'swarm', 'build', 'verify', 'inspect', 'oracle', 'mutate', 'report', 'inspector']);

function usageError(message) {
  const e = new Error(message);
  e.usage = true;
  return e;
}

function collectMulti(argv, name) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}` && i + 1 < argv.length) out.push(argv[++i]);
    else if (argv[i].startsWith(`--${name}=`)) out.push(argv[i].slice(name.length + 3));
  }
  return out;
}

function requireCase(args) {
  const c = args._[0];
  if (!c) throw usageError('caseDir required');
  let st;
  try { st = statSync(c); } catch { throw usageError(`case directory not found: ${c}`); }
  if (!st.isDirectory()) throw usageError(`case path is not a directory: ${c}`);
  const norm = c.replace(/[\\/]+$/, '');
  return norm === '' || /^[A-Za-z]:$/.test(norm) ? c : norm;
}

function report(caseDir) {
  const outDir = join(caseDir, 'out');
  const summary = readJson(join(outDir, 'build-summary.json'));
  const foreman = readJson(join(outDir, 'foreman.json'), {});
  const scouts = readJson(join(outDir, 'scouts', 'index.json'), {});
  const corpus = readJson(join(outDir, 'corpus.json'), {});
  if (!summary) throw new Error('No build-summary.json; run build first');
  const codecPath = join(outDir, 'codec.mjs');
  if (!existsSync(codecPath)) throw new Error('No out/codec.mjs; run build first');
  const v = readJson(join(outDir, 'verification.json'), null) || summary.verification;
  const currentSha = sha256(readFileSync(codecPath));
  if (!v) throw new Error('No verification.json; run verify or build first');
  if (v.codecSha256 !== currentSha) {
    throw new Error(`verification.json is for codec ${v.codecSha256}, but out/codec.mjs is ${currentSha}; run verify or build first`);
  }
  const repairRounds = Number.isInteger(summary.finalRound) ? summary.finalRound : Math.max(0, (summary.rounds ?? 1) - 1);
  const lines = [];
  lines.push(`# Reliquary report: ${corpus.case}`);
  lines.push('');
  lines.push(`Generated ${nowIso()}.`);
  lines.push('');
  lines.push('## Result');
  lines.push('');
  lines.push(`- **${v.ok ? 'PASS' : 'FAIL'}** after ${summary.rounds} model call(s)`);
  lines.push(`- Format: **${foreman.format_name || 'unknown'}**`);
  lines.push(`- Round-trip: train **${v.train.passed}/${v.train.total}**, held out **${v.heldout.passed}/${v.heldout.total}**`);
  lines.push(`- Original app accepted rebuilt files: **${v.oracle.passed}/${v.oracle.total}** (byte-identical round-trip; the edit probe below is the writer test)`);
  if (v.mutationProof) {
    const p = v.mutationProof;
    lines.push(`- Edit probe (fields changed, row added, rebuilt, opened by the original app): **${p.ok ? 'PASS' : 'FAIL'}** on ${p.checks.filter((c) => c.ok).length}/${p.checks.length} files`);
    for (const c of p.checks) {
      lines.push(`  - ${c.file}: name=Wren the Bold, gold=777777, +1 row; ${c.changedBytes ?? '?'} bytes changed; original app read back ${JSON.stringify(c.oracleReadout || null)}`);
    }
  }
  lines.push(`- Codec: \`${caseDir.replace(/\\/g, '/').replace(/\/+$/, '')}/out/codec.mjs\` sha256 \`${v.codecSha256}\``);
  lines.push(`- Editable fields exposed: **${v.schemaFields}**`);
  lines.push('');
  lines.push('## Corpus and context');
  lines.push('');
  lines.push(`- Training files: ${corpus.trainFiles}; held out: ${corpus.heldoutFiles}; raw bytes: ${fmtInt(corpus.totalBytes)}`);
  lines.push(`- Pack: ${fmtInt(corpus.chars)} chars, about ${fmtInt(corpus.estTokens)} estimated tokens, sent whole to every scout in one request`);
  if (scouts.scouts?.length) {
    lines.push('- Scout calls:');
    for (const s of scouts.scouts) lines.push(`  - ${s.scout}: ${s.findings} findings, ${s.fields} field hypotheses, ${(s.elapsedMs / 1000).toFixed(1)}s, ${fmtInt(s.usageTotalTokens || 0)} tokens`);
  }
  lines.push('');
  lines.push(`## Format notes (Foreman round 0${repairRounds > 0 ? `; superseded by repair round ${repairRounds} where they differ` : ''})`);
  lines.push('');
  if (repairRounds > 0) {
    lines.push(`> These are the Foreman's round-0 notes from \`out/foreman.json\`. The shipped codec is repair round ${repairRounds}; see \`out/repair/round-${repairRounds}.json\` and the README for the corrected field mapping.`);
    lines.push('');
  }
  lines.push(foreman.summary || '');
  lines.push('');
  const repair = repairRounds > 0 ? readJson(join(outDir, 'repair', `round-${repairRounds}.json`), null) : null;
  lines.push('```text');
  lines.push(foreman.format_notes || '');
  lines.push('```');
  lines.push('');
  if (repairRounds > 0) {
    lines.push(`## Repair round ${repairRounds}`);
    lines.push('');
    if (repair) {
      lines.push(`- Diagnosis: ${repair.diagnosis || 'n/a'}`);
      if (Array.isArray(repair.changes)) {
        for (const c of repair.changes) lines.push(`- Change: ${typeof c === 'string' ? c : JSON.stringify(c)}`);
      } else if (repair.changes) {
        lines.push(`- Changes: ${String(repair.changes).replace(/\s+/g, ' ').trim()}`);
      }
    } else {
      lines.push(`- See \`out/repair/round-${repairRounds}.json\`.`);
    }
    lines.push('');
    lines.push('For the committed artifacts, `out/foreman.json` above and `out/build-summary.json` keep the raw Foreman round-0 output, so its format notes still describe the pre-repair META mapping. The shipped module is the repair round above. The `codecSha256` values written at the time record the raw model text; the final module is that repair text trimmed with a trailing newline. New builds hash the normalized module they write.');
    lines.push('');
  }
  lines.push('## Usage');
  lines.push('');
  const scoutList = Array.isArray(scouts.scouts) ? scouts.scouts : [];
  const scoutCalls = scoutList.length;
  const scoutTokens = scoutList.reduce((n, s) => n + (Number(s.usageTotalTokens) || 0), 0);
  const buildCalls = Number(summary.rounds || 0);
  const buildTokens = Number(summary.usage?.totalTokens || 0);
  lines.push(`- Scout calls (${scoutCalls}): **${fmtInt(scoutTokens)}** tokens.`);
  lines.push(`- Build calls (${buildCalls}, Foreman and repair): **${fmtInt(buildTokens)}** tokens.`);
  lines.push(`- Total across ${scoutCalls + buildCalls} completed calls: **${fmtInt(scoutTokens + buildTokens)}** tokens.`);
  lines.push('');
  lines.push('## Reproduce');
  lines.push('');
  lines.push('```bash');
  lines.push(`node src/cli.mjs pack ${caseDir}`);
  lines.push(`node src/cli.mjs swarm ${caseDir} --resume --concurrency 1`);
  lines.push(`node src/cli.mjs build ${caseDir} --repairs 3`);
  lines.push(`node src/cli.mjs verify ${caseDir}`);
  lines.push(`node src/cli.mjs inspector ${caseDir}`);
  lines.push(`node src/cli.mjs mutate ${caseDir} --base train/000.cind --set <path>=<value>`);
  lines.push('```');
  const path = join(outDir, 'REPORT.md');
  writeText(path, lines.join('\n') + '\n');
  console.log('wrote', path);
}

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { console.log(HELP); return; }
  if (!COMMANDS.has(cmd)) throw usageError(`unknown command: ${cmd}`);
  const rest = argv.slice(1);
  const sets = collectMulti(rest, 'set');
  const args = parseArgs(rest);
  const caseDir = requireCase(args);

  if (cmd === 'pack') {
    const { corpus } = packCase(caseDir);
    console.log(`[pack] ${corpus.trainFiles} train + ${corpus.heldoutFiles} heldout | ${fmtInt(corpus.totalBytes)} bytes | ${fmtInt(corpus.chars)} chars | ~${fmtInt(corpus.estTokens)} est tokens`);
    console.log(`[pack] wrote ${join(caseDir, 'out', 'pack.txt')} and corpus.json`);
    return;
  }
  if (cmd === 'swarm') {
    await runScouts(caseDir, { resume: !!args.resume, concurrency: args.concurrency, only: args.only, model: args.model, effort: args.effort, maxTokens: args['max-tokens'] });
    return;
  }
  if (cmd === 'build') {
    const s = await runBuild(caseDir, { resume: !!args.resume, repairs: args.repairs, maxTokens: args['max-tokens'], effort: args.effort, 'repair-effort': args['repair-effort'], model: args.model });
    if (!s.ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'verify') {
    const codecPath = args.codec || join(caseDir, 'out', 'codec.mjs');
    const v = await verifyCodec(caseDir, codecPath);
    printVerification(v);
    if (!args.codec) writeJson(join(caseDir, 'out', 'verification.json'), v);
    else console.log('(custom --codec: out/verification.json left unchanged)');
    if (!v.ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'inspect') {
    const rel = args._[1];
    if (!rel) throw usageError('sampleRel required');
    const codec = await loadCodec(caseDir);
    try {
      const buf = sampleBuffer(caseDir, rel);
      console.log(JSON.stringify(await codec.parse(buf), null, 2));
    } finally {
      await codec.close();
    }
    return;
  }
  if (cmd === 'oracle') {
    const fileArg = args._[1];
    if (!fileArg) throw usageError('file required');
    let file = fileArg;
    if (!/^[A-Za-z]:[\\/]|^[\\/]/.test(file)) {
      const candidates = [join(caseDir, file), join(caseDir, 'samples', file), resolve(file)];
      file = candidates.find((p) => existsSync(p)) || file;
    }
    file = resolve(file);
    const r = runOracle(caseDir, file, 'inspect');
    if (!r.ok) { console.error(r.stderr || r.error || 'oracle rejected file'); process.exitCode = 1; return; }
    console.log(r.stdout);
    return;
  }
  if (cmd === 'mutate') {
    if (!args.base) throw usageError('--base train/000.cind is required');
    if (!sets.length) throw usageError('at least one --set path=value is required');
    const parsedSets = sets.map(parseSetArg);
    const m = await mutateFile(caseDir, { base: args.base, sets: parsedSets, outFile: args.out || null });
    const { buffer: _b, ...restM } = m;
    console.log(JSON.stringify(restM, null, 2));
    if (!m.oracleValid) process.exitCode = 1;
    return;
  }
  if (cmd === 'report') { report(caseDir); return; }
  if (cmd === 'inspector') {
    await startInspector(caseDir, { port: args.port ?? 4180 });
    await new Promise(() => {});
    return;
  }
}

main().catch((e) => {
  console.error('[relic] error:', e.message);
  process.exit(e.usage ? 2 : 1);
});
