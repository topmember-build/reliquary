#!/usr/bin/env node
// Reliquary CLI. All commands take a case directory, e.g. cases/cinder.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { packCase } from './pack.mjs';
import { runScouts } from './swarm.mjs';
import { runBuild } from './build.mjs';
import { oracleInspect, printVerification, runOracle, verifyCodec } from './verify.mjs';
import { loadCodec, mutateFile, parseSetArg, sampleBuffer, coerceValue } from './mutate.mjs';
import { startInspector } from './inspector.mjs';
import { fmtInt, nowIso, parseArgs, readJson, writeJson, writeText } from './util.mjs';

const HELP = `Reliquary: recover a file format from artifacts alone.

Usage: node src/cli.mjs <command> <caseDir> [options]

  pack      <caseDir>                       Build the whole-corpus hexdump pack
  swarm     <caseDir> [--resume] [--concurrency 1] [--only id,id]
                                            Run five Savant scouts over the full corpus
  build     <caseDir> [--resume] [--repairs 3] [--max-tokens 80000] [--effort high]
                                            Foreman writes codec.mjs; deterministic repair loop
  verify    <caseDir> [--codec path]        Round-trip train + heldout and run the original app
  inspect   <caseDir> <sampleRel>           Parse a sample with the recovered codec
  oracle    <caseDir> <file>                Run the original app's inspector on a file
  mutate    <caseDir> --base train/000.cind --set path=value [--set ...] [--out file]
                                            Edit, rebuild, validate with the original app
  report    <caseDir>                       Write out/<case>/REPORT.md summary
  inspector <caseDir> [--port 4180]         Open the visual inspector server
`;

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
  if (!c) throw new Error('caseDir required');
  if (!existsSync(c)) throw new Error(`case directory not found: ${c}`);
  return c.replace(/[\\/]+$/, '');
}

function report(caseDir) {
  const outDir = join(caseDir, 'out');
  const summary = readJson(join(outDir, 'build-summary.json'));
  const foreman = readJson(join(outDir, 'foreman.json'), {});
  const scouts = readJson(join(outDir, 'scouts', 'index.json'), {});
  const corpus = readJson(join(outDir, 'corpus.json'), {});
  if (!summary) throw new Error('No build-summary.json; run build first');
  const v = summary.verification;
  const lines = [];
  lines.push(`# Reliquary report: ${corpus.case}`);
  lines.push('');
  lines.push(`Generated ${nowIso()}.`);
  lines.push('');
  lines.push('## Result');
  lines.push('');
  lines.push(`- **${summary.ok ? 'PASS' : 'FAIL'}** after ${summary.rounds} model call(s)`);
  lines.push(`- Format: **${foreman.format_name || 'unknown'}**`);
  lines.push(`- Round-trip: train **${v.train.passed}/${v.train.total}**, held out **${v.heldout.passed}/${v.heldout.total}**`);
  lines.push(`- Original app accepted rebuilt files: **${v.oracle.passed}/${v.oracle.total}**`);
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
  lines.push('## Format notes (from the Foreman)');
  lines.push('');
  lines.push(foreman.summary || '');
  lines.push('');
  lines.push('```text');
  lines.push(foreman.format_notes || '');
  lines.push('```');
  lines.push('');
  lines.push('## Usage');
  lines.push('');
  lines.push(`Total tokens across ${summary.rounds} calls: **${fmtInt(summary.usage?.totalTokens || 0)}**.`);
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
  if (!cmd || cmd === 'help' || cmd === '--help') { console.log(HELP); return; }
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
    const v = await verifyCodec(caseDir, args.codec || join(caseDir, 'out', 'codec.mjs'));
    printVerification(v);
    if (!v.ok) process.exitCode = 1;
    return;
  }
  if (cmd === 'inspect') {
    const rel = args._[1];
    if (!rel) throw new Error('sampleRel required');
    const codec = await loadCodec(caseDir);
    const buf = sampleBuffer(caseDir, rel);
    console.log(JSON.stringify(codec.parse(buf), null, 2));
    return;
  }
  if (cmd === 'oracle') {
    const file = args._[1];
    if (!file) throw new Error('file required');
    const r = runOracle(caseDir, file, 'inspect');
    if (!r.ok) { console.error(r.stderr || r.error || 'oracle rejected file'); process.exitCode = 1; return; }
    console.log(r.stdout);
    return;
  }
  if (cmd === 'mutate') {
    if (!args.base) throw new Error('--base train/000.cind is required');
    const parsedSets = sets.map(parseSetArg).map(([p, v]) => [p, coerceValue(v)]);
    const m = await mutateFile(caseDir, { base: args.base, sets: parsedSets, outFile: args.out || null });
    const { buffer: _b, ...restM } = m;
    console.log(JSON.stringify(restM, null, 2));
    if (!m.oracleValid) process.exitCode = 1;
    return;
  }
  if (cmd === 'report') { report(caseDir); return; }
  if (cmd === 'inspector') {
    await startInspector(caseDir, { port: args.port || 4180 });
    await new Promise(() => {});
    return;
  }
  throw new Error(`unknown command: ${cmd}`);
}

main().catch((e) => {
  console.error('[relic] error:', e.message);
  process.exit(1);
});
