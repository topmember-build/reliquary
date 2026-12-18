# Reliquary build prompts

These are the exact prompts to hand to coding agents to build Reliquary from an empty repo. They assume Node 20+, Python 3.11+, and a SubQ API key in `SUBQ_API_KEY` or `~/.config/opencode/subq-api-key`. Never put the key in a prompt, README, log or commit.

Build order matters: the deterministic gate comes before the UI and the film.

---

## Prompt 0: clock and non-negotiables

```text
You are building Reliquary, a second entry for the SubQ Contextmaxxing Competition. Deadline is Fri Dec 18, 2026 11:59pm PT. Do not touch the existing Attest project. Work only in contextmax/reliquary.

Non-negotiables:
- Savant is model id subq-savant-1.4 at https://api.subq.ai/v1. Never print or commit the API key.
- Every scout sees the COMPLETE training corpus in ONE request. No chunking, no RAG.
- The original app's source and holdout files never enter a model prompt. Prompts contain only sample hexdumps.
- The proof must be deterministic: parse -> JSON round-trip -> build equals original bytes, including held-out files, and the untouched original app accepts rebuilt and mutated files.
- No per-file lookup tables, file name checks or hardcoded hashes in the codec.
- Be honest in every doc: Cinder is a bundled fixture standing in for a dead app, not third-party abandonware.

Deliver a public-ready MIT repo with README, docs, source, the Cinder case, a working local inspector, and receipts.
```

---

## Prompt 1: fixture app and corpus

```text
Create the bundled demo case at cases/cinder.

Write cases/cinder/source/cinder_oracle.py, a small deterministic Python CLI representing a dead game's save reader. It must implement a real binary format with:
- a 28-byte header: magic CIND, u16 version 3, u16 flag bits, u32 save_id, u64 created_at, u32 body_len, u32 body_crc32 over the body
- chunks of 4-byte ASCII tag + u32 LE length + payload
- required chunks META (16-byte name, 12-byte class, u16 level, u32 gold, u32 playtime, u8 difficulty, u8 alignment, u16 deaths), STAT (six u16), INVT (u16 count + count*8-byte entries), QEST (u16 count + count*6-byte entries), MAPS (u16 width, u16 height, width*height tile bytes 0..9)
- optional SKIL chunk (u8 count + count*3-byte entries)
- strict validation errors for bad magic, version, lengths, CRC, duplicate/unknown/missing chunks, ranges, counts.
CLI: inspect <file> prints JSON; validate <file> prints OK + summary or INVALID + reason.

Write cases/cinder/source/make_corpus.py with a fixed seed to generate 110 training and 8 heldout .cind files (heldout includes large maps). Save samples in samples/train and samples/heldout, and semantic ground truth in source/ground-truth.json. The generator and ground truth must never be included in prompts.

Add cases/cinder/case.json with label, slug, and the oracle script path. Run the generator and verify every sample passes the oracle. Add tests for oracle accept/reject.
```

---

## Prompt 2: corpus pack and order-of-magnitude check

```text
Implement src/util.mjs and src/pack.mjs.

packCase(caseDir) must:
- read only samples/train files into a canonical byte-accurate hexdump (16 bytes per row, offset, hex, ASCII), with a header, file index and total; mention that held-out files exist but never include their bytes or hashes in the pack.
- write cases/<case>/out/pack.txt and corpus.json with trainFiles, heldoutFiles, totalBytes, chars, estTokens, file list with sha256.
- use a conservative estimator (chars / 2) for dense hex+ASCII rows; measure actual prompt tokens from API receipts. Cinder packs to about 1.75M estimated tokens (1,776,867 to 1,776,963 actual prompt tokens per scout), which excludes short-context models.
- concurrency defaults to 1: one request is about 1.78M input tokens, and a retry can overlap a still-running server request, so sequential calls stay under the 5M concurrent-input-token limit. (Concurrency 2 hit 429s when retries overlapped.)
- never read cases/<case>/source.

Write tests proving the pack contains no fixture source identifiers, no ground-truth strings and no held-out bytes. Print pack stats.
```

---

## Prompt 3: Savant client and swarm

```text
Implement src/savant.mjs (copy the proven SSE + retry + strict JSON-schema Chat Completions client from Attest if available), src/schemas.mjs, src/prompts.mjs and src/swarm.mjs.

The client must stream SSE, keep long requests alive, retry retryable statuses and broken streams, parse strict JSON content, redact the API key, and return receipts with model, ms, attempts, finishReason and usage.

Run five scout calls, each with the entire pack in one user message, concurrency 1 by default, resumable:
1. container: header, magic, version, flags, lengths, checksum, chunk directory, optional chunks.
2. differential: localize varying fields, strings, counts, record strides, map blobs using comparisons.
3. semantic: name every field, array count and entry stride; propose a human data model.
4. codec: checksums, length/count invariants, endianness, recomputation rules and edge cases.
5. redteam: rare variants, zero counts, optional sections and where naive parsers fail.

Strict scout schema: lens, summary, findings[file,start,end,kind,claim,evidence,confidence], field_hypotheses[name,scope,offset,size,type,description,evidence,confidence], open_questions. Offsets are DECIMAL absolute file offsets. Cap findings and hypotheses to keep output under the token cap.

Save cases/<case>/out/scouts/<id>.json and <id>.receipt.json with prompt hashes, prompt chars, usage and raw content. Write index.json. Support --resume, --only and --concurrency. Never print the API key.
```

---

## Prompt 4: Foreman and deterministic repair

```text
Implement src/verify.mjs and src/build.mjs.

Verifier (no model):
- run static checks first and fail closed; load codec.mjs in a separate child process with a scratch cwd, stripped environment, heap cap and per-request timeout
- for every train and heldout sample: parse -> JSON stringify/parse -> build -> Buffer compare; record first diff offsets and byte contexts
- write rebuilt files to a temp path and run the original app's validate command; count oracle passes
- require exports parse, build, schema; reject codecs with sample names, sample hashes, >120k chars, huge base64 literals, long numeric lookup tables, eval/Function, dynamic import, require, import.meta, process, globalThis, fetch, WebAssembly, Worker or disallowed imports
- after round-trip and oracle checks, run an edit probe on train/000 and heldout/000: find name and gold string/integer fields plus an array of object records, set name to Wren the Bold, gold to 777777, append one cloned row (nudging only a qty/quantity/count field to 7, never an enum such as quest state), rebuild, and require the original app to validate and read back the new name, gold and array length. A codec that copies checksums/counts instead of computing them fails here.
- report train passed/total, heldout passed/total, oracle passed/total, edit probe and errors

Foreman:
- system prompt: synthesize scout reports + full corpus into format_name, summary, format_notes, fields and codec_code
- codec contract: ESM, Node built-ins only; parse returns plain JSON-serializable object; build(parse(buf)) equals buf for every valid file; checksums, lengths and counts must be recomputed, not copied; no full-file hidden copy; expose semantic fields under clear names; schema export with field paths/descriptions; handle variable counts, optional chunks, large maps and zero counts; no running code in the prompt
- strict JSON schema with codec_code as a string
- save foreman.json, attempts/round-0.codec.mjs, raw receipts and receipt with usage
- `build --resume`: every completed foreman/repair output is checkpointed under attempts/round-N.codec.mjs and runs/*.receipt.json; resume restores the latest saved round and continues without paying for it again (long calls can die on a network reset)

Repair loop (default 3 rounds):
- verify; if failed, send full corpus + current codec + verifier and edit-probe errors to Savant with a repair schema (diagnosis, changes, codec_code); tell it to recompute counts/checksums, decode opaque scalar trailers, and when the app reads back a different scalar value than was written, find which parsed field holds the app-reported value to correct the offset/width
- overwrite codec.mjs, re-verify, save every attempt and receipt; never loosen the verifier
- write verification.json and build-summary.json with ok, rounds, hashes and usage totals

CLI commands: pack, swarm, build, verify.
```

---

## Prompt 5: mutation proof and inspector

```text
Implement src/mutate.mjs, src/inspector.mjs, web/index.html, web/style.css, web/app.js and src/cli.mjs.

Mutation: load codec, parse a sample, accept only schema field paths from --set path=value, coerce by schema type and range, build, re-parse the built bytes and record the actual after values, reject edits that do not survive or change no bytes, write cases/<case>/out/mutated/..., run oracle validate and inspect.

Inspector server on 127.0.0.1:4180 (no external packages):
- GET /api/state: case, files, heldout, corpus stats, scouts summary, format, verification, schema
- GET /api/sample?rel=...: bytes as base64, parsed fields, schema, oracle inspect result
- POST /api/build {rel, fields}: build, run oracle validate/inspect on a temp file, return bytes base64, changed byte offsets, oracle validity, oracle readout and errors
- serve web/ static files; validate sample rel to prevent path traversal

UI:
- dark archival lab look, readable at 1440x900 without page scroll; left sidebar with train and held-out files; main hero with recovered format and verified counts; split board with byte view and recovered fields + oracle dock
- render arbitrary parsed objects: scalar inputs, booleans, nested objects, arrays of objects as editable tables with add/remove row; hide keys starting with underscore and huge base64 blobs
- debounce edits, POST /api/build, re-render hex with changed bytes highlighted in amber, update oracle dock to show ORIGINAL APP ACCEPTS or REJECTED with error
- Reset and Download .cind buttons; schema descriptions as tooltips and hints
- no framework build step, works offline, polished typography and clear states
```

---

## Prompt 6: run, inspect, rehearse

```text
Run the full pipeline on cases/cinder:
node src/cli.mjs pack cases/cinder
node src/cli.mjs swarm cases/cinder --resume --concurrency 1
node src/cli.mjs build cases/cinder --repairs 3
node src/cli.mjs verify cases/cinder
node src/cli.mjs report cases/cinder
Then start the inspector, open a sample, edit the hero name and gold, confirm changed bytes highlight, ORIGINAL APP ACCEPTS, and the oracle readout shows the edited values. Save screenshots and the mutation JSON.

Do not claim success unless verification.json shows ok true, train and heldout all pass and oracle passes. If a repair loop fails, read the exact verifier diffs and fix the prompt or the codec root cause; never weaken checks.
```

---

## Prompt 7: README, receipts, film and entry

```text
Write README.md with: one-line pitch, demo film link, the exact result numbers from build-summary and verification, how the swarm works, how Savant is used (model id, one request per scout over the whole corpus, no retrieval, concurrency, token counts and cost from receipts), proof table, how to reproduce on Cinder, how to point at your own case, limits (fixture target, held-out from same generator) and ethics/rules.

Include screenshots: inspector with ORIGINAL APP ACCEPTS, byte diff highlight, scout/foreman receipts, terminal verification. Keep the repo public. Make sure no API key, temp path or source leak is in git history.

Record a 45-55 second demo film:
- 0-5s: dead app files, "110 save files from a program nobody can update."
- 5-12s: "No source. No docs. One request per scout." show corpus stats and five lenses.
- 12-22s: recovered format, 110/110 + 8/8 held out, verification command PASS.
- 22-36s: inspector, edit name and gold, changed bytes light up, ORIGINAL APP ACCEPTS, readout shows the new hero.
- 36-45s: "Point it at your own folder." repo URL + #BuiltWithSavant #contest.
Use real footage of the running inspector and terminal only.

Post on X from the public account with repo link, demo video, tag @subquadratic, #BuiltWithSavant #contest. Fill the contest form and submit only after showing the exact values to the account owner and getting an explicit OK.
```
