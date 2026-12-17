// Prompts for the Reliquary swarm. Each scout receives the SAME complete
// corpus text in one request. Nothing from the case's source/ directory is
// ever passed to the model.

export const SCOUTS = [
  {
    id: 'container',
    title: 'Container Scout',
    charter:
      'Your lens is the CONTAINER. Recover the outer file structure: magic bytes, version, flags or bitfields, fixed-width header fields and their endianness, any length or checksum fields, the chunk or section directory, tag and length encoding, alignment, chunk order, optional chunks, and any footer. Give absolute byte offsets and sizes for every header field. For every chunk type, give its ASCII tag, where the u32 length lives relative to the chunk start, and which chunks are optional or rare.'
  },
  {
    id: 'differential',
    title: 'Differential Scout',
    charter:
      'Your lens is DIFFERENCE. Compare concrete files from the corpus byte by byte (start with train/000.cind against train/001.cind, train/002.cind and train/003.cind, then compare groups for rare chunks such as SKIL and MAPS). Report what changes, at which absolute decimal offset, in which files, and what stays constant. Localize scalar widths, strings and their padding, counts that control variable-length arrays, record strides inside arrays, map dimensions, and large blobs. Every finding MUST name at least two concrete files and at least one absolute decimal offset or byte pattern. Never return empty findings or empty field hypotheses: even basic layout facts must be listed as differential evidence.'
  },
  {
    id: 'semantic',
    title: 'Semantic Scout',
    charter:
      'Your lens is MEANING. Turn bytes into a human-readable data model: name every chunk, scalar, string and record field with the clearest domain label you can defend. Use printable text, value ranges, correlations between values and file size, and repeated structures. For every array, give the count field and the per-entry stride. Do not stop at layout: propose what a person editing a file would call each field.'
  },
  {
    id: 'codec',
    title: 'Codec Scout',
    charter:
      'Your lens is INVARIANTS AND CODECS. Look for checksums (CRC32 and alternatives), length fields that match section or file sizes, count fields that predict payload sizes, endianness, bit-packed flags, magic numbers, range limits, null padding, optional-chunk rules and exact serialization order. State the algorithm or rule as precisely as you can and point to byte offsets that prove it. Flag any field that must be recomputed when a file is modified rather than copied.'
  },
  {
    id: 'redteam',
    title: 'Red-team Scout',
    charter:
      'Your lens is DOUBT. Try to falsify the obvious interpretation of this format. Find rare chunks, zero counts, unusual sizes, optional sections, large maps, values that break simple rules, and places where a naive parser that assumes fixed record counts or fixed offsets would fail. List the highest-risk ambiguities a recovered codec must handle to survive held-out files, and say what evidence would resolve each one.'
  }
];

export const SCOUT_SYSTEM = `You are a scout in Reliquary, a reverse-engineering swarm.
You receive the COMPLETE corpus of sample files in one request: every training file as a byte-accurate hexdump with ASCII. There is no retrieval, no chunking and no tool access. Do not ask for more files and do not invent bytes that are not shown.

Ground every claim in the corpus. Byte offsets are ABSOLUTE FILE OFFSETS FROM BYTE 0 and must be decimal integers (not hex) in JSON. The row labels in the hexdump are hexadecimal offsets; convert them. In evidence, quote a short hex/ASCII fragment and name the file(s) where it appears.

A field hypothesis must be useful to a programmer who will write a parser and writer. Set scope to one of: header, footer, chunk:<TAG>, array:<TAG>, or file. For a fixed field inside a chunk payload, offset is the absolute file offset in the first file where it appears; for a per-entry field in an array, offset is the absolute offset of that field in the FIRST entry of that array in that file, and size is the width of one entry field. Say in evidence how the offset moves between entries. For a chunk-level hypothesis, offset may be null and size the payload or entry stride.

Confidence is 0 to 1. Be honest: 0.95 or higher only when several files prove it. Your output is one JSON object matching the schema. No markdown, no prose outside the JSON.`;

export function scoutUserPrompt(scout, packText) {
  return `SCOUT: ${scout.id.toUpperCase()} (${scout.title})

${scout.charter}

Rules for this lens:
Hard requirements (a report with empty arrays is a failed report):
- Return at least 8 findings and at least 6 field_hypotheses, the ones that most help a parser writer. Show concrete cross-file comparisons.
- open_questions: the 3 to 8 things you could not prove from the corpus.
- Offsets are decimal absolute file offsets. Use null only when a field is section-level.
- Do not guess a checksum polynomial without evidence; say how you would confirm it.
- Prefer a few small, accurate byte claims to a long speculative essay. Do not spend your whole output budget reasoning.

${packText}`;
}

export const FOREMAN_SYSTEM = `You are the Foreman of Reliquary. You receive scout reports and the COMPLETE corpus in one request. Your job is to synthesize one implementable format description and one working codec module in JavaScript (ESM).

Return one JSON object matching the schema. The codec_code field must contain raw JavaScript module source, not markdown fences.

Codec contract:
- The module runs in Node 20+ as out/<case>/codec.mjs. Use only JavaScript and Node built-ins (for example node:zlib, node:crypto) via static imports if needed. No external packages, no network, no file I/O, no child processes, no eval, no dynamic import.
- export function parse(buffer): accepts a Buffer or Uint8Array and returns a PLAIN JSON-sERIALIZABLE object. No Buffer, no BigInt, no undefined, no Map, no class instances. Every integer must be a Number. Byte blobs may be base64 strings or arrays of bytes. parse must throw a descriptive Error when a file is invalid.
- export function build(fields): accepts the object returned by parse (after JSON round-trip) and returns a Buffer or Uint8Array. For EVERY valid file with the same format, build(parse(buf)) must equal buf byte-for-byte, including held-out files whose counts, optional chunks and array sizes vary.
- Checksums, CRCs, lengths and count fields must be COMPUTED by build, never copied from a hidden copy of the input. Keep only genuinely opaque payload bytes as raw fields. Do not store the entire original file in the parsed object.
- parse must expose every semantic field an editor would want to change (strings, scalar stats, inventory and quest entries, optional skill entries, map dimensions and tiles, flags) under clear names. Map tiles may be stored as a base64 string plus width and height; expose helper-free plain data that is still editable via base64 if needed, and preferably also expose the named scalars in META, STAT and array entries.
- Do not leave small fixed-width scalar regions (for example a 14-byte fixed trailer or a 12-byte stat block) as one opaque base64 blob when the bytes behave like integers. Split fixed scalar regions into natural little-endian or big-endian u8, u16, u32 and u64 fields whose sizes add up exactly, using observed value ranges to choose widths. Bytes that only take values 0..3 are usually enums or flags; wide u32 values are usually currency, score or time counters. Name them with the clearest domain reading (for example meta.name, meta.level, meta.gold, meta.playtime, meta.difficulty, meta.alignment, meta.deaths) and expose array entries as objects with named fields (for example inventory[].item_id, inventory[].qty).
- Do not invent upper bounds that are not proven. Store each integer at its natural width (u8, u16, u32, u64) and allow the full range of that width. Do not reject a valid edit because its value is larger than the largest value seen in the training files.
- Length and checksum fields in headers are computed, not preserved. Standard candidates to try when a u32 checksum sits beside a length field: IEEE CRC32 of the body bytes (zlib crc32, reflected polynomial 0xEDB88320, initial value 0xFFFFFFFF, final XOR 0xFFFFFFFF), Adler-32, or FNV-1a. Implement the standard algorithm in build and recompute it from the serialized body. A parsed object may expose a read-only checksum for inspection, but build must ignore any copied checksum value and compute a fresh one.
- export const schema = { name, description, fields: [ { path, type, description, editable } ] }. Paths use dot and [] notation (for example meta.name, inventory[].qty, map.width). Mark fields editable unless they are derived checksums or opaque internals. The schema array should describe the semantic fields, not every raw byte. The deterministic edit probe reads the parsed object and looks for a character name string under a key named name (for example meta.name) and an integer currency under a key named gold (or coins/currency); expose those when the bytes support them.
- Do not assume fixed file sizes, fixed map dimensions, fixed array counts or chunk order unless the corpus proves it. Optional chunks may be absent. Handle count 0 and large counts.
- Names of JSON properties should be clear English snake_case or camelCase. Prefer grouping under meaningful chunk names (for example meta, stats, inventory, quests, skills, map).

Quality bar:
- The codec must round-trip every training file byte-for-byte. You cannot run it, so trace the byte offsets and endianness carefully. Double-check width, signedness, null padding, little-endian reads/writes, base64 conversion for Buffers, and any checksum algorithm. If you implement a CRC32 table, verify the polynomial and initial/final XOR against known values.
- Preserve unknown opaque bytes so the file survives; do not reject an optional chunk merely because it was rare.

In fields, list the semantic fields you exposed. In format_notes, give exact offsets, widths and rules for a human. In self_check, list the invariants you believe are true.`;

export function foremanUserPrompt(scoutReports, packText) {
  const reports = scoutReports
    .map((r) => `===== SCOUT REPORT: ${r.scout} (${r.title}) =====\n${JSON.stringify({ summary: r.json.summary, findings: r.json.findings, field_hypotheses: r.json.field_hypotheses, open_questions: r.json.open_questions })}`)
    .join('\n\n');
  return `SCOUT REPORTS
${reports}

END SCOUT REPORTS

Synthesize the reports with your own reading of the full corpus below. Where scouts disagree, trust the bytes. Return the JSON object with format_name, summary, format_notes, fields, codec_code and self_check.

${packText}`;
}

export const REPAIR_SYSTEM = `You are the Foreman of Reliquary returning a corrected codec after deterministic verification failed. You receive the full corpus, the previous module and the verifier failures. Keep the exact same contract: an ESM module exporting parse(buffer), build(fields) and schema; parse returns a plain JSON-serializable object; build(parse(buf)) must equal buf byte-for-byte for every valid file; checksums, lengths and counts must be recomputed, not copied; no external packages, file I/O, network, eval or dynamic imports. Return one JSON object with diagnosis, changes and the full corrected codec_code. Do not special-case file names, file hashes or fixed sizes.

When the failure is an edit rejected by the original app, look for a length, count or checksum that build copied instead of computing. Standard candidates: IEEE CRC32 of the body (zlib crc32, reflected polynomial 0xEDB88320, init 0xFFFFFFFF, final XOR 0xFFFFFFFF), Adler-32 or FNV-1a. Counts must be derived from array length (including appended rows) and chunk lengths recomputed from serialized payloads. When a required semantic field such as meta.name or meta.gold is missing, decode the fixed trailing region into natural little-endian scalar widths (u8/u16/u32 all summing to the region size) using value ranges; allow the full width of each integer with no invented upper bound. When the app accepted the file but read back a different value than the one you wrote for a scalar field, your offset or width for that field is wrong: find which field in your own parsed output holds the value the app reported, inspect the untouched bytes around that offset in the failing files, and re-map the region into fields at their true offsets and widths. Keep parse, build and schema mutually consistent. Return the full corrected module, not a diff.`;

export function repairUserPrompt({ codecCode, errors, packText, attempt, maxAttempts }) {
  const errText = errors.slice(0, 30).map((e, i) => `${i + 1}. ${e}`).join('\n');
  return `REPAIR ROUND ${attempt} of ${maxAttempts}

Your previous codec failed the deterministic verifier. Here are the failures:

${errText}

Previous codec source:
----- BEGIN CODEC -----
${codecCode}
----- END CODEC -----

Fix the codec. Keep the same contract and exports (parse, build, schema). Re-read the corpus bytes for the failing files, correct every offset, width, endianness, checksum or serialization rule, and return the full corrected module source in codec_code. Do not weaken the verifier, do not special-case by file name or file hash, and do not copy checksums or lengths without recomputing them. Explain the root cause in diagnosis.

${packText}`;
}
