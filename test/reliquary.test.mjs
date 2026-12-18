import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hexdump, packCase } from '../src/pack.mjs';
import {
  coerceForSchemaField, coerceValue, getPath, mutateFile, parseSetArg, sampleBuffer,
  schemaFieldFor, setPath
} from '../src/mutate.mjs';
import { firstDiff, runOracle, semanticProbe, staticChecks, verifyCodec } from '../src/verify.mjs';
import { openCodec } from '../src/codec-host.mjs';
import { parseArgs, parseIntOption } from '../src/util.mjs';
import { startInspector } from '../src/inspector.mjs';

const CASE = 'cases/cinder';

test('hexdump is byte-accurate and shows ASCII', () => {
  const out = hexdump(Buffer.from([0x43, 0x49, 0x4e, 0x44, 0x00, 0x41, 0xff]));
  assert.match(out, /^00000000  43 49 4e 44 00 41 ff/);
  assert.match(out, /\|CIND\.A\.\|$/);
});

test('pack contains only samples, never fixture source or held-out bytes', () => {
  const { corpus, text } = packCase(CASE, { write: false });
  assert.equal(corpus.trainFiles, 110);
  assert.equal(corpus.heldoutFiles, 8);
  assert.ok(corpus.estTokens > 800000, 'corpus should need a large context window');
  assert.ok(!text.includes('cinder_oracle'), 'fixture source name leaked into pack');
  assert.ok(!text.includes('binascii.crc32'), 'fixture source code leaked into pack');
  assert.ok(!text.includes('ground-truth'), 'ground truth leaked into pack');
  for (const h of corpus.heldout) {
    assert.ok(!text.includes(h.sha256.slice(0, 16)), `held-out hash leaked: ${h.rel}`);
    assert.ok(!text.includes(`FILE ${h.rel}`), `held-out file header leaked: ${h.rel}`);
  }
});

test('packCase with write:false leaves no output directory behind', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reliquary-pack-'));
  try {
    mkdirSync(join(dir, 'samples', 'train'), { recursive: true });
    writeFileSync(join(dir, 'samples', 'train', 'sample.bin'), Buffer.from([0, 1, 2, 255]));
    const { corpus, text } = packCase(dir, { write: false });
    assert.equal(corpus.trainFiles, 1);
    assert.equal(corpus.heldoutFiles, 0);
    assert.ok(!existsSync(join(dir, 'out')), 'packCase(write:false) must not create out/');
    assert.match(text, /FILE train\/sample\.bin/);
    assert.match(text, /\|\.\.\.\.\|$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('path edits and value coercion', () => {
  const obj = { meta: { name: 'Aria', gold: 5 }, inventory: [{ qty: 1 }, { qty: 2 }], flags: [1, 0] };
  assert.deepEqual(parseSetArg('meta.gold=99999'), ['meta.gold', '99999']);
  assert.throws(() => parseSetArg('meta.gold'), /path=value/);
  assert.throws(() => parseSetArg('=value'), /path=value/);
  assert.equal(coerceValue('99999'), 99999);
  assert.equal(coerceValue('true'), true);
  assert.equal(coerceValue('Wren the Bold'), 'Wren the Bold');
  setPath(obj, 'meta.name', 'Wren');
  setPath(obj, 'inventory[1].qty', 7);
  setPath(obj, 'flags[0]', 9);
  assert.equal(getPath(obj, 'meta.name'), 'Wren');
  assert.equal(getPath(obj, 'inventory[1].qty'), 7);
  assert.equal(getPath(obj, 'flags[0]'), 9);

  const schema = { fields: [
    { path: 'meta.name', type: 'string', editable: true },
    { path: 'meta.level', type: 'u16', editable: true },
    { path: 'meta.gold', type: 'u32', editable: true },
    { path: 'meta.opt', type: 'bool', editable: true },
    { path: 'map.tiles', type: 'base64', editable: true }
  ] };
  const strField = schemaFieldFor(schema, 'meta.name');
  const lvlField = schemaFieldFor(schema, 'meta.level');
  const goldField = schemaFieldFor(schema, 'meta.gold');
  const boolField = schemaFieldFor(schema, 'meta.opt');
  const tilesField = schemaFieldFor(schema, 'map.tiles');
  assert.equal(schemaFieldFor(schema, 'meta.trailer_u16_0'), null);
  assert.equal(schemaFieldFor(schema, 'inventory[0].qty'), null);
  assert.equal(coerceForSchemaField(strField, '007'), '007');
  assert.equal(coerceForSchemaField(strField, 'true'), 'true');
  assert.equal(coerceForSchemaField(lvlField, '7'), 7);
  assert.throws(() => coerceForSchemaField(lvlField, '70000'), /between 0 and 65535/);
  assert.throws(() => coerceForSchemaField(lvlField, '1.5'), /integer/);
  assert.throws(() => coerceForSchemaField(goldField, '4294967296'), /between 0 and 4294967295/);
  assert.equal(coerceForSchemaField(boolField, 'true'), true);
  assert.equal(coerceForSchemaField(boolField, 'false'), false);
  assert.throws(() => coerceForSchemaField(boolField, '1'), /expected true or false/);
  assert.equal(coerceForSchemaField(tilesField, 'not a number'), 'not a number');
});

test('argument parsing and numeric option validation', () => {
  assert.deepEqual(parseArgs(['cases/cinder', '--resume', 'false', '--only', 'container,codec']), {
    _: ['cases/cinder'], resume: false, only: 'container,codec'
  });
  assert.equal(parseArgs(['--resume=false']).resume, false);
  assert.equal(parseArgs(['--resume']).resume, true);
  assert.equal(parseArgs(['--only=container']).only, 'container');
  assert.equal(parseIntOption('concurrency', undefined, 1, 1), 1);
  assert.equal(parseIntOption('concurrency', '2', 1, 1), 2);
  assert.throws(() => parseIntOption('concurrency', 'abc', 1, 1), /must be an integer/);
  assert.throws(() => parseIntOption('concurrency', '0', 1, 1), />= 1/);
  assert.throws(() => parseIntOption('concurrency', true, 1, 1), /requires a number/);
});

test('sampleBuffer validates references and never escapes samples/', () => {
  const buf = sampleBuffer(CASE, 'heldout/000.cind');
  assert.equal(buf.length, 4390);
  for (const bad of ['../case.json', 'train/../heldout/000.cind', 'train/..', 'train/NUL', 'train/CON', '/etc/passwd', 'train/', 'other/000.cind']) {
    assert.throws(() => sampleBuffer(CASE, bad), /invalid sample reference/, bad);
  }
  assert.throws(() => sampleBuffer(CASE, 'train/does-not-exist.cind'), /sample not found/);
});

test('firstDiff finds the first differing byte', () => {
  assert.equal(firstDiff(Buffer.from([1, 2, 3]), Buffer.from([1, 2, 3])), -1);
  assert.equal(firstDiff(Buffer.from([1, 2, 3]), Buffer.from([1, 9, 3])), 1);
  assert.equal(firstDiff(Buffer.from([1, 2]), Buffer.from([1, 2, 3])), 2);
});

test('static checks fail closed on hostile codecs', () => {
  const corpus = JSON.parse(readFileSync(join(CASE, 'out', 'corpus.json'), 'utf8'));
  const good = readFileSync(join(CASE, 'out', 'codec.mjs'), 'utf8');
  assert.deepEqual(staticChecks(good, corpus), []);
  const first = corpus.files[0];
  const badSources = {
    fs: "import fs from 'node:fs'; export function parse() {}",
    child: "import { spawn } from 'node:child_process'; export function parse() {}",
    dynamic: "export async function parse() { await import('node:fs'); }",
    require: "export function parse() { return require('fs'); }",
    process: "export function parse() { return process.env.SECRET; }",
    globalThis: "export function parse() { return globalThis.process; }",
    fetch: "export function parse() { return fetch('http://example.invalid'); }",
    worker: "export function parse() { return new Worker('x'); }",
    wasm: "export function parse() { return WebAssembly; }",
    eval: "export function parse() { return eval('1'); }",
    hash: `export function parse() { return '${first.sha256.slice(0, 16)}'; }`,
    filename: `export function parse() { return '${first.rel.split('/').pop()}'; }`
  };
  for (const [label, source] of Object.entries(badSources)) {
    assert.ok(staticChecks(source, corpus).length > 0, `static checks missed ${label}`);
  }
});

test('codec host isolates console noise, process exits and timeouts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reliquary-codec-test-'));
  try {
    const noisy = join(dir, 'noisy.mjs');
    writeFileSync(noisy, "export const schema = { fields: [] }; export function parse() { console.log('protocol noise'); return { ok: 1 }; } export function build() { return Buffer.from([1, 2, 3]); }");
    const c = await openCodec(noisy, { timeoutMs: 5000 });
    assert.deepEqual(await c.parse(Buffer.from([9])), { ok: 1 });
    assert.deepEqual(await c.build({}), Buffer.from([1, 2, 3]));
    await c.close();

    const evil = join(dir, 'evil.mjs');
    writeFileSync(evil, 'export function parse() { process.exit(3); } export function build() { return Buffer.alloc(0); }');
    const e = await openCodec(evil, { timeoutMs: 5000 });
    await assert.rejects(() => e.parse(Buffer.from([1])), /exited|not running/);
    await e.close();

    const hang = join(dir, 'hang.mjs');
    writeFileSync(hang, 'export function parse() { while (true) {} } export function build() { return Buffer.alloc(0); }');
    const h = await openCodec(hang, { timeoutMs: 300 });
    await assert.rejects(() => h.parse(Buffer.from([1])), /timed out/);
    await h.close();

    const broken = join(dir, 'broken.mjs');
    writeFileSync(broken, "throw new Error('boom');");
    await assert.rejects(() => openCodec(broken, { timeoutMs: 5000 }), /boom/);

    const beforeScratch = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('reliquary-codec-')));
    const hangLoad = join(dir, 'hang-load.mjs');
    writeFileSync(hangLoad, 'while (true) {} export function parse() {}');
    await assert.rejects(() => openCodec(hangLoad, { timeoutMs: 300 }), /did not load/);
    const leaked = readdirSync(tmpdir()).filter((n) => n.startsWith('reliquary-codec-') && !beforeScratch.has(n));
    assert.deepEqual(leaked, [], 'failed codec loads must clean up their scratch directories');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyCodec fails closed before running a codec with static problems', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reliquary-static-test-'));
  try {
    const bad = join(dir, 'bad.mjs');
    writeFileSync(bad, "import { readFileSync } from 'node:fs'; export const schema = { fields: [] }; export function parse() { return {}; } export function build() { return Buffer.alloc(0); }");
    const r = await verifyCodec(CASE, bad);
    assert.equal(r.ok, false);
    assert.ok(r.staticProblems.some((p) => p.includes('node:fs')));
    assert.equal(r.mutationProof, undefined);
    assert.equal(r.train.passed, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mutate rejects paths outside the schema, invalid values and no-op edits', async () => {
  await assert.rejects(
    () => mutateFile(CASE, { base: 'heldout/000.cind', sets: [['meta.trailer_u16_0', '1']] }),
    /not in the recovered schema/
  );
  await assert.rejects(
    () => mutateFile(CASE, { base: 'heldout/000.cind', sets: [['meta.gold', '4294967296']] }),
    /between 0 and 4294967295/
  );
  await assert.rejects(
    () => mutateFile(CASE, { base: 'heldout/000.cind', sets: [['skills[0].skill_id', '42']] }),
    /not present/
  );
  await assert.rejects(
    () => mutateFile(CASE, { base: 'heldout/000.cind', sets: [['map.width', '59']] }),
    /tile count mismatch/
  );
  await assert.rejects(
    () => mutateFile(CASE, { base: 'heldout/000.cind', sets: [['meta.name', 'Elowen']] }),
    /no byte changes/
  );
});

test('edit probe fails a codec that exposes no semantic fields', async () => {
  const stub = { parse: () => ({}), build: () => Buffer.alloc(0) };
  const probe = await semanticProbe(CASE, stub);
  assert.equal(probe.ok, false);
  assert.match(probe.errors[0], /could not find/);
  assert.equal(probe.checks.every((c) => c.ok === false), true);
});

test('recovered codec passes round-trip, held-out, oracle and edit probe', async () => {
  const v = await verifyCodec(CASE, join(CASE, 'out', 'codec.mjs'));
  assert.equal(v.ok, true, (v.errors || []).join('\n'));
  assert.equal(v.train.passed, 110);
  assert.equal(v.heldout.passed, 8);
  assert.equal(v.oracle.passed, 118);
  assert.equal(v.mutationProof?.ok, true);
  assert.ok(v.schemaFields >= 10);
});

test('dead app accepts real samples and rejects a corrupted one', () => {
  const good = join(CASE, 'samples', 'train', '000.cind');
  assert.equal(runOracle(CASE, good, 'validate').ok, true);
  const held = join(CASE, 'samples', 'heldout', '002.cind');
  assert.equal(runOracle(CASE, held, 'validate').ok, true);
  const dir = mkdtempSync(join(tmpdir(), 'reliquary-oracle-test-'));
  try {
    const bad = join(dir, 'corrupt.cind');
    const buf = Buffer.from(readFileSync(good));
    buf[40] ^= 0xff;
    writeFileSync(bad, buf);
    assert.equal(runOracle(CASE, bad, 'validate').ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inspector HTTP API is guarded and returns an accepted edit', async () => {
  const server = await startInspector(CASE, { port: 0 });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    const stateRes = await fetch(`${base}/api/state`);
    assert.equal(stateRes.status, 200);
    assert.match(stateRes.headers.get('content-security-policy') || '', /default-src 'self'/);
    assert.equal(stateRes.headers.get('x-content-type-options'), 'nosniff');
    const state = await stateRes.json();
    assert.equal(state.verificationMatchesCodec, true);
    assert.equal(state.codecSchema.fields.length, 13);

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /id="livePill"/);
    const favRes = await fetch(`${base}/favicon.ico`);
    assert.equal(favRes.status, 204);

    const badOrigin = await fetch(`${base}/api/build`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://evil.example' }, body: '{}'
    });
    assert.equal(badOrigin.status, 403);
    const badType = await fetch(`${base}/api/build`, {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}'
    });
    assert.equal(badType.status, 415);
    const badJson = await fetch(`${base}/api/build`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad'
    });
    assert.equal(badJson.status, 400);
    const badRel = await fetch(`${base}/api/sample?rel=${encodeURIComponent('../case.json')}`);
    assert.equal(badRel.status, 400);
    const missingFields = await fetch(`${base}/api/build`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rel: 'heldout/000.cind' })
    });
    assert.equal(missingFields.status, 400);

    const hostStatus = await new Promise((resolvePromise, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/state', headers: { host: 'evil.example' } },
        (res) => { res.resume(); res.on('end', () => resolvePromise(res.statusCode)); }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(hostStatus, 403);

    const sampleRes = await fetch(`${base}/api/sample?rel=${encodeURIComponent('heldout/000.cind')}`);
    assert.equal(sampleRes.status, 200);
    const sample = await sampleRes.json();
    assert.equal(sample.oracleValid, true);
    const fields = JSON.parse(JSON.stringify(sample.fields));
    fields.meta.name = 'Wren the Bold';
    fields.meta.gold = 777777;
    const buildRes = await fetch(`${base}/api/build`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rel: 'heldout/000.cind', fields })
    });
    assert.equal(buildRes.status, 200);
    const built = await buildRes.json();
    assert.equal(built.ok, true);
    assert.equal(built.oracleValid, true);
    assert.equal(built.oracleReadoutError, null);
    assert.equal(built.oracle.meta.name, 'Wren the Bold');
    assert.equal(built.oracle.meta.gold, 777777);
    assert.equal(built.changedBytes, 20);
    assert.equal(built.diffTruncated, false);

    const failFields = JSON.parse(JSON.stringify(sample.fields));
    failFields.map.width = 59;
    const failRes = await fetch(`${base}/api/build`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ rel: 'heldout/000.cind', fields: failFields })
    });
    assert.equal(failRes.status, 200);
    const failed = await failRes.json();
    assert.equal(failed.ok, false);
    assert.equal(failed.buildFailed, true);
  } finally {
    const closed = new Promise((resolvePromise) => server.once('close', resolvePromise));
    server.close();
    server.closeAllConnections?.();
    await closed;
  }
});
