// Child process that loads a recovered codec and answers parse/build requests
// as newline-delimited JSON on stdin/stdout. The host runs it with its cwd set
// to an empty scratch directory and without API keys in the environment, so a
// faulty or hostile codec cannot end or rewrite the verifier's process.
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const out = process.stdout.write.bind(process.stdout);
const send = (msg) => { out(JSON.stringify(msg) + '\n'); };

// Anything the codec prints goes to stderr so it cannot corrupt the protocol.
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  console[level] = (...args) => {
    try { process.stderr.write(`[codec console.${level}] ${args.map(String).join(' ')}\n`); } catch {}
  };
}

let codec;
try {
  const codecPath = process.argv[2];
  if (!codecPath) throw new Error('codec path required');
  codec = await import(pathToFileURL(codecPath).href);
  let schema = null;
  if (codec.schema && typeof codec.schema === 'object') {
    try { schema = JSON.parse(JSON.stringify(codec.schema)); } catch { schema = null; }
  }
  send({
    ready: true,
    schema,
    hasParse: typeof codec.parse === 'function',
    hasBuild: typeof codec.build === 'function'
  });
} catch (e) {
  send({ ready: false, error: { name: e?.name || 'Error', message: String(e?.message || e).slice(0, 600) } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const id = req.id;
  try {
    if (!codec) throw new Error('codec failed to load');
    if (req.op === 'parse') {
      const buf = Buffer.from(String(req.data || ''), 'base64');
      const parsed = await codec.parse(buf);
      let json;
      try { json = JSON.stringify(parsed); } catch (e) { throw new Error(`parse result is not JSON-serializable: ${e.message}`); }
      if (json === undefined) throw new Error('parse must return an object');
      send({ id, ok: true, json });
    } else if (req.op === 'build') {
      const fields = JSON.parse(req.json);
      const built = await codec.build(fields);
      if (!(built instanceof Uint8Array)) throw new Error('build must return a Buffer or Uint8Array');
      send({ id, ok: true, data: Buffer.from(built).toString('base64') });
    } else {
      send({ id, ok: false, error: { name: 'Error', message: `unknown op: ${String(req.op)}` } });
    }
  } catch (e) {
    send({ id, ok: false, error: { name: e?.name || 'Error', message: String(e?.message || e).slice(0, 600) } });
  }
});
rl.on('close', () => { process.exitCode = 0; });
