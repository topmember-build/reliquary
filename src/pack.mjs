// Corpus packer: turns a folder of unknown binary samples into a single
// whole-corpus text view. Every scout sees this exact text in one request.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { estimateTokens, sha256, writeJson, writeText } from './util.mjs';

const ASCII = Array.from({ length: 256 }, (_, i) => (i >= 32 && i <= 126 ? String.fromCharCode(i) : '.'));

export function hexdump(buf, base = 0) {
  const lines = [];
  for (let off = 0; off < buf.length; off += 16) {
    const row = buf.subarray(off, Math.min(off + 16, buf.length));
    const hex = Array.from(row, (b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.from(row, (b) => ASCII[b]).join('');
    lines.push(`${(base + off).toString(16).padStart(8, '0')}  ${hex.padEnd(47, ' ')}  |${ascii}|`);
  }
  return lines.join('\n');
}

export function packCase(caseDir, { write = true } = {}) {
  const outDir = join(caseDir, 'out');
  const samplesDir = join(caseDir, 'samples');
  const trainDir = join(samplesDir, 'train');
  const heldDir = join(samplesDir, 'heldout');
  if (!existsSync(trainDir)) throw new Error(`No samples/train directory in ${caseDir}`);

  const train = readdirSync(trainDir).filter((f) => statSync(join(trainDir, f)).isFile()).sort();
  const held = existsSync(heldDir) ? readdirSync(heldDir).filter((f) => statSync(join(heldDir, f)).isFile()).sort() : [];

  const files = [];
  const blocks = [];
  let totalBytes = 0;
  for (const name of train) {
    const rel = `train/${name}`;
    const buf = readFileSync(join(trainDir, name));
    totalBytes += buf.length;
    const digest = sha256(buf);
    files.push({ rel, bytes: buf.length, sha256: digest });
    blocks.push(`===== FILE ${rel} | ${buf.length} bytes | sha256 ${digest.slice(0, 12)} =====\n${hexdump(buf)}`);
  }
  const heldout = held.map((name) => {
    const buf = readFileSync(join(heldDir, name));
    return { rel: `heldout/${name}`, bytes: buf.length, sha256: sha256(buf) };
  });

  const index = [
    'RELIQUARY CORPUS',
    `Training files: ${files.length}`,
    `Total raw bytes: ${totalBytes}`,
    'All byte offsets are absolute file offsets in hexadecimal.',
    'Offsets in claims must use decimal integers; the hexdump row labels are hexadecimal.',
    'Held-out files exist and are not shown here. The recovered codec must generalise to them.',
    '',
    'FILE INDEX',
    ...files.map((f) => `${f.rel}  ${f.bytes} bytes  sha256:${f.sha256.slice(0, 16)}`),
    '',
    'FILES'
  ].join('\n');

  const text = index + '\n' + blocks.join('\n\n') + '\n';
  const corpus = {
    case: basename(resolve(caseDir)),
    generatedAt: new Date().toISOString(),
    trainFiles: files.length,
    heldoutFiles: heldout.length,
    totalBytes,
    chars: text.length,
    estTokens: estimateTokens(text),
    files,
    heldout
  };
  if (write) {
    writeText(join(outDir, 'pack.txt'), text);
    writeJson(join(outDir, 'corpus.json'), corpus);
  }
  return { corpus, text };
}
