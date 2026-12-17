// Local inspector: a visual workbench for a recovered codec. The browser sends
// edited fields to this server, which rebuilds the file, runs the original app
// on it, and returns the new bytes, diff map and oracle readout.
import http from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCodec, sampleBuffer } from './mutate.mjs';
import { ensureDir, nowIso, readJson, sha256, writeJson } from './util.mjs';
import { oracleInspect, oracleSpec, runOracle } from './verify.mjs';

const WEB_DIR = fileURLToPath(new URL('../web/', import.meta.url));
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png' };

function send(res, status, body, type = 'application/json; charset=utf-8') {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'content-length': buf.length });
  res.end(buf);
}

async function readBody(req, limit = 2_000_000) {
  return new Promise((resolvePromise, reject) => {
    let n = 0;
    const chunks = [];
    req.on('data', (c) => { n += c.length; if (n > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function diffOffsets(a, b) {
  const out = [];
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) out.push(i);
  return out;
}

export async function startInspector(caseDir, opts = {}) {
  const outDir = join(caseDir, 'out');
  const port = Number(opts.port ?? 4180);
  const host = '127.0.0.1';
  const corpus = readJson(join(outDir, 'corpus.json'));
  if (!corpus) throw new Error('Run pack first');
  const foreman = readJson(join(outDir, 'foreman.json'), null);
  const verification = readJson(join(outDir, 'verification.json'), null);
  const cfg = readJson(join(caseDir, 'case.json'), {});
  const codec = await loadCodec(caseDir);
  ensureDir(join(outDir, 'tmp'));

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${host}:${port}`);
      if (req.method === 'GET' && url.pathname === '/api/state') {
        return send(res, 200, {
          case: corpus.case, label: cfg.label || corpus.case,
          files: corpus.files, heldout: corpus.heldout,
          corpus: { trainFiles: corpus.trainFiles, heldoutFiles: corpus.heldoutFiles, totalBytes: corpus.totalBytes, chars: corpus.chars, estTokens: corpus.estTokens },
          scouts: readJson(join(outDir, 'scouts', 'index.json'), null),
          format: foreman, verification,
          codecSchema: codec.schema || null,
          oracle: oracleSpec(caseDir).label,
          generatedAt: nowIso()
        });
      }
      if (req.method === 'GET' && url.pathname === '/api/sample') {
        const rel = url.searchParams.get('rel') || '';
        const buf = sampleBuffer(caseDir, rel);
        const fields = JSON.parse(JSON.stringify(codec.parse(buf)));
        const o = runOracle(caseDir, join(caseDir, 'samples', rel), 'inspect');
        return send(res, 200, {
          rel, bytes: buf.length, sha256: sha256(buf), bytesBase64: buf.toString('base64'),
          fields, schema: codec.schema || null,
          oracleValid: o.ok, oracleError: o.ok ? null : (o.stderr || o.error || '').trim(),
          oracle: o.ok ? JSON.parse(o.stdout) : null
        });
      }
      if (req.method === 'POST' && url.pathname === '/api/build') {
        const body = JSON.parse(await readBody(req));
        const rel = String(body.rel || '');
        const base = sampleBuffer(caseDir, rel);
        const fields = body.fields;
        if (!fields || typeof fields !== 'object') return send(res, 400, { ok: false, error: 'fields object required' });
        let built;
        try {
          built = Buffer.from(await codec.build(JSON.parse(JSON.stringify(fields))));
        } catch (e) {
          return send(res, 200, { ok: false, error: `codec build failed: ${e.message}`, oracleValid: false });
        }
        const tmp = join(outDir, 'tmp', `edit-${randomBytes(6).toString('hex')}.cind`);
        writeFileSync(tmp, built);
        const v = runOracle(caseDir, tmp, 'validate');
        let oracle = null;
        if (v.ok) {
          try { oracle = oracleInspect(caseDir, tmp); } catch (e) { /* readout unavailable */ }
        }
        try { rmSync(tmp, { force: true }); } catch {}
        const diff = diffOffsets(base, built);
        return send(res, 200, {
          ok: true,
          bytesBase64: built.toString('base64'),
          bytes: built.length,
          sha256: sha256(built),
          baseBytes: base.length,
          changedBytes: diff.length,
          diffOffsets: diff.slice(0, 4000),
          diffTruncated: diff.length > 4000,
          oracleValid: v.ok,
          oracleError: v.ok ? null : (v.stderr || v.error || 'rejected').trim(),
          oracle
        });
      }
      if (req.method === 'GET') {
        const rel = url.pathname === '/' ? '/index.html' : url.pathname;
        if (rel.includes('..')) return send(res, 400, { error: 'bad path' });
        const file = resolve(WEB_DIR, '.' + rel);
        if (!file.startsWith(resolve(WEB_DIR)) || !existsSync(file)) return send(res, 404, { error: 'not found' });
        return send(res, 200, readFileSync(file), MIME[file.slice(file.lastIndexOf('.'))] || 'application/octet-stream');
      }
      return send(res, 405, { error: 'method not allowed' });
    } catch (e) {
      return send(res, 500, { ok: false, error: e.message });
    }
  });

  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolvePromise);
  });
  console.log(`[inspector] Reliquary inspector for ${cfg.label || corpus.case}: http://${host}:${port}/`);
  return server;
}
