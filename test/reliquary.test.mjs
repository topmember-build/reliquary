import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { hexdump, packCase } from '../src/pack.mjs';
import { coerceValue, getPath, parseSetArg, setPath } from '../src/mutate.mjs';
import { firstDiff, runOracle, semanticProbe, verifyCodec } from '../src/verify.mjs';

const ROOT = resolve('.');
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

test('path edits and value coercion', () => {
  const obj = { meta: { name: 'Aria', gold: 5 }, inventory: [{ qty: 1 }, { qty: 2 }], flags: [1, 0] };
  assert.deepEqual(parseSetArg('meta.gold=99999'), ['meta.gold', '99999']);
  assert.equal(coerceValue('99999'), 99999);
  assert.equal(coerceValue('true'), true);
  assert.equal(coerceValue('Wren the Bold'), 'Wren the Bold');
  setPath(obj, 'meta.name', 'Wren');
  setPath(obj, 'inventory[1].qty', 7);
  setPath(obj, 'flags[0]', 9);
  assert.equal(getPath(obj, 'meta.name'), 'Wren');
  assert.equal(getPath(obj, 'inventory[1].qty'), 7);
  assert.equal(getPath(obj, 'flags[0]'), 9);
});

test('firstDiff finds the first differing byte', () => {
  assert.equal(firstDiff(Buffer.from([1, 2, 3]), Buffer.from([1, 2, 3])), -1);
  assert.equal(firstDiff(Buffer.from([1, 2, 3]), Buffer.from([1, 9, 3])), 1);
  assert.equal(firstDiff(Buffer.from([1, 2]), Buffer.from([1, 2, 3])), 2);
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
  const bad = join(CASE, 'out', 'test-corrupt.cind');
  const buf = Buffer.from(readFileSync(good));
  buf[40] ^= 0xff;
  writeFileSync(bad, buf);
  assert.equal(runOracle(CASE, bad, 'validate').ok, false);
  try { unlinkSync(bad); } catch {}
});
