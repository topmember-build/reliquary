# Reliquary

**Recover the file format of a dead program from its files alone, then write new files the original program opens.**

Reliquary gives five SubQ Savant scouts the **complete corpus** of sample files in one request each. There is no source code, no documentation, no retrieval index and no chunking. The scouts report the container layout, field boundaries, record strides and invariants. A Foreman call then writes a JavaScript parser, writer and field schema. A deterministic verifier round-trips every training and held-out file, runs an edit probe, and hands rebuilt files to the untouched original application.

Repository: https://github.com/topmember-build/reliquary

On the bundled Cinder case, the committed run passed:

- **110/110** training files and **8/8** held-out files round-trip byte-for-byte.
- The untouched original app accepts all **118** rebuilt files.
- The edit probe changes the hero name and gold and appends an array row on one training and one held-out save. The original app validates both files and reads back the new values.
- In the visual inspector, editing `heldout/000.cind` from `Elowen` / `2973` to `Wren the Bold` / `777777` changes 20 bytes, recomputes the body CRC32 stored in the header, and the original app still accepts the file.

![Reliquary inspector after editing a held-out save](media/inspector-02-heldout-edited.png)

[Watch the 31-second demo](media/reliquary-demo.mp4) (captions and an original synthesized music bed; no voiceover).

## The Cinder result

| Check | Result | Evidence |
|---|---|---|
| Training round-trip | **110/110** byte-exact | `cases/cinder/out/verification.json` |
| Held-out round-trip (never in a prompt) | **8/8** byte-exact | `cases/cinder/out/verification.json` |
| Untouched original app accepts rebuilt files | **118/118** (byte-identical rebuilds; see the writer proof below) | `cases/cinder/out/verification.json` |
| Edit probe: fields changed, row appended, rebuilt, validated, read back | **PASS** on 2/2 files | `mutationProof` in `verification.json` |
| Static cheating checks | no problems | `staticProblems: []` |
| Recovered editable fields | **13** | `schema` in `cases/cinder/out/codec.mjs` |
| Codec written by Savant | committed module 13,005 bytes incl trailing newline (13,004 chars from Savant), sha256 `0df155f7095005c144ee541635b4ecc2d70ff565b989d9d78655d03d5887e409` | `build-summary.json` |
| Long-context calls that produced the codec | 5 scouts + 1 Foreman + 1 repair | `out/scouts/*.receipt.json`, `out/runs/*.receipt.json` |

The recovered format is CIND, a little-endian container: a 28-byte header (magic, version, flags, sequence id, a 64-bit `created_at` that the codec splits into two u32s, body length and body CRC32), then tagged chunks with a u32 length and payload. The chunks are `META`, `STAT`, `INVT`, `QEST`, an optional `SKIL`, and `MAPS` with dimensions and a tile grid. `build` recomputes every chunk length, array count, body length and the IEEE CRC32 over the body.

The schema exposes **13 editable paths**. Not all of them are present in every save: `skills[].skill_id` needs the optional `SKIL` chunk (absent from all 8 held-out files and 72 of 110 training files), and an edit on a file without it fails instead of silently succeeding. `map.width` and `map.height` need a matching `map.tiles` length. `map.tiles` is edited as base64 text. The parser round-trips every sample exactly, but a few field names and record splits are inferred rather than proven; the fixture section below lists them.

The edit probe result:

| File | Edits | Rebuilt size | Original app | Readback |
|---|---|---|---|---|
| `train/000.cind` | `meta.name = "Wren the Bold"`, `meta.gold = 777777`, append one `quests[]` row (6 to 7) | 9,277 bytes | accepted | `name="Wren the Bold"`, `gold=777777` |
| `heldout/000.cind` | `meta.name = "Wren the Bold"`, `meta.gold = 777777`, append one `inventory[]` row (19 to 20) | 4,398 bytes | accepted | `name="Wren the Bold"`, `gold=777777` |

The probe's `changedBytes` count (8,161 and 3,760) is an index-wise comparison, so it includes every byte shifted by the longer array chunk. The live inspector edit of `heldout/000.cind` does not change the file length: it changes exactly 20 bytes (4 CRC32 bytes at offsets 24-27, 13 name bytes at 36-48, 3 gold bytes at 66-68). Evidence is in `media/inspector-edit-evidence.json`.

## Why this needs long context

A file format is not a local pattern. It is a set of invariants spread across a corpus: a constant header, a count that predicts the size of a distant array, a checksum over a remote body, a map whose dimensions sit far from the tiles they describe, an optional chunk that appears in only some files. A retrieval window can show a model a few plausible records; it cannot show that one count field explains the length of every inventory in the corpus or that a rare chunk is optional.

Reliquary's answer is blunt: put the entire corpus in every call. On Cinder each scout reads 110 save files, 712,578 raw bytes rendered as a byte-accurate hexdump with ASCII, in a single user message. The corpus pack is 3,490,489 characters. The five scouts differ in their lens:

| Scout | Lens | Findings / field hypotheses |
|---|---|---|
| Container | magic, version, flags, lengths, checksums, chunk framing and optional sections | 18 / 18 |
| Differential | byte-by-byte comparisons across concrete files to localize what changes and what stays fixed | 10 / 15 |
| Semantic | human-readable names for every chunk, scalar, string and record field | 13 / 18 |
| Codec | checksums, length and count invariants, endianness, bitfields and recomputation rules | 14 / 18 |
| Red team | rare variants, zero counts, optional chunks and places a naive parser breaks | 18 / 23 |

Each returns strict JSON with findings (file, absolute byte range, evidence, confidence), field hypotheses (scope, byte offset, width, type) and open questions. Reports, raw API receipts and the run context live in `cases/cinder/out/scouts/`.

## How Savant is used

- **Model**: `subq-savant-1.4` at `https://api.subq.ai/v1`, through the Chat Completions API with strict JSON Schema response formats and streaming SSE.
- **Scouts**: five calls, each carrying the full 3,490,489-character corpus pack in one request. No retrieval, no chunking. Actual prompt usage per scout is about 1.777M input tokens.
- **Foreman**: one call with the five scout reports plus the same complete corpus. It emits format notes, 29 field descriptions and a first codec module. A deterministic repair round then ships the final `cases/cinder/out/codec.mjs`.
- **Repair**: deterministic verifier failures are returned to Savant with the full corpus and the previous module, for at most three rounds. A repair is never allowed to weaken the verifier.
- **Concurrency 1**: the API allows 5M input tokens in flight. One request is about 1.78M tokens, and a retry can overlap a still-running request, so overlapping calls at concurrency 2 hit 429s. Sequential calls stay under the limit even through a reconnect.
- **Key handling**: the key is read from `SUBQ_API_KEY` or `~/.config/opencode/subq-api-key`, never written to receipts, logs or git.

### Actual usage for the committed run

Seven long-context calls completed and produced the committed artifacts. Token counts are copied from the API `usage` field in each receipt.

| Call | Wall time | Prompt tokens | Completion tokens | Total tokens |
|---|---:|---:|---:|---:|
| Scout: container | 233.7 s | 1,776,886 | 20,632 | 1,797,518 |
| Scout: differential | 221.2 s | 1,776,963 | 16,361 | 1,793,324 |
| Scout: semantic | 247.0 s | 1,776,867 | 19,174 | 1,796,041 |
| Scout: codec | 239.0 s | 1,776,881 | 22,869 | 1,799,750 |
| Scout: red team | 390.1 s | 1,776,901 | 33,323 | 1,810,224 |
| Foreman (codec round 0) | 354.9 s | 1,798,596 | 29,816 | 1,828,412 |
| Repair round 1 (corrected META mapping) | 165.4 s | 1,781,387 | 10,600 | 1,791,987 |
| **Total** | **1,851.3 s** | **12,464,481** | **152,775** | **12,617,256** |

Completion tokens include the model's reasoning tokens. The semantic scout and Foreman prompts were heavily cached (`1,776,768` and `1,798,528` cached tokens); the other scouts ranged from zero to `384`, and the repair cache was zero. Receipts are the source of truth: `cases/cinder/out/scouts/*.receipt.json` and `cases/cinder/out/runs/*.receipt.json`.

**What is not in the table.** A few earlier calls failed and returned no usage to save, so they are not included in the totals above. Before the minimum item counts and output budget were settled, a concurrency-2 scout wave hit 429s, a red-team call ended at `finish=length` with no content, and two differential calls returned empty results (0 findings, 0 field hypotheses). One repair attempt was cut after 617 s by a network reset (`ECONNRESET` followed by DNS failures) and was retried with `--resume`; its token usage was never received. These attempts are not counted as successful calls or as evidence. The details come from development logs that are not committed.

### What the repair fixed

The first Foreman codec passed all round-trips and all 118 original-app validations, but failed the edit probe: writing `777777` to `meta.gold` did not change the gold the original app read back. Repair round 1 received the full corpus, the previous 13,001-character module and the two edit-probe errors. It diagnosed that the two u32s in the 14-byte META trailer were swapped: `gold` is the u32 at payload offset 30 (trailer offset 2), and the other u32 is at payload offset 34. It swapped the two fields in `parseMeta`, `buildMeta` and the schema. The full verifier then passed. The diagnosis and diff of changes are in `cases/cinder/out/repair/round-1.json`; the round-0 and round-1 attempts are preserved in `cases/cinder/out/attempts/`; the failures given to the model are in `runs/repair-1.receipt.json`.

**Hash and notes provenance.** `out/foreman.json` is the raw round-0 Foreman output: its `codecSha256` (`34f0c842…`) is the SHA-256 of the raw 13,001-character `out/attempts/round-0.codec.mjs` string, and its format notes describe the pre-repair META mapping. `out/repair/round-1.json` records the raw 13,004-character repair text (`5a497992…`). The shipped `out/codec.mjs` is that repair text trimmed with one trailing newline: 13,005 bytes, SHA-256 `0df155f7…`, the hash in `verification.json`. New builds hash the normalized module they write. The committed `foreman.json` and `build-summary.json.format` are kept as round-0 evidence, not as the final format description.

One diagnostic in the very first probe run was a bug in the probe, not the codec: the probe nudged every key named `state` on the cloned array row to `7`, which pushed a quest state outside its allowed range. The probe now only nudges `qty`, `quantity` or `count` and leaves enum-like fields alone. This did not loosen any check: the name, gold, appended-row, validation and readback requirements are unchanged.

## How the proof works

| Claim | Proof | Where |
|---|---|---|
| The recovered byte layout is exact | `parse(buf)` returns plain JSON-serializable data; `build(parse(buf))` equals the original bytes for every training file | `cases/cinder/out/verification.json` |
| The layout generalises beyond the prompt | The same round-trip passes all 8 held-out files, which never enter the pack. They vary values and counts, include large maps, and the held-out split has no optional `SKIL` chunk | `verification.json` |
| The rebuild is accepted by the original software | Each byte-identical rebuild is validated by the unmodified Python oracle. This confirms the corpus is valid; it is not by itself proof of the writer. The edit probe below is the writer proof | `verification.json` |
| The writer computes structure instead of copying it | Edit probe: change name, gold and append a row, rebuild, then require the untouched app to validate and read back the edits and the new array length | `verification.json` -> `mutationProof` |
| The model never read the source | The pack contains only `.cind` sample hexdumps. Source, generator and ground truth live in `cases/cinder/source/` and are excluded from every prompt; receipts record prompt and pack hashes and `sourceFilesIncluded: false` | `out/scouts/*.receipt.json`, `test/reliquary.test.mjs` |
| A person can change semantic fields | The local inspector edits typed fields, rebuilds, highlights changed bytes, downloads the file and shows the original app's readout | `src/inspector.mjs`, `web/`, `media/` |
| Long context is doing the work | Every scout and Foreman prompt contains the whole corpus; receipts report actual prompt tokens. No retrieval is used | receipts and `out/corpus.json` |

The codec is also checked for obvious cheating. Static checks fail closed on oversized sources, sample filenames, sample hashes, embedded base64 blobs longer than 700 characters, long numeric lookup tables, large escaped byte blobs or string-literal totals, `eval`, `Function`, dynamic imports, `require`, `import.meta`, `process`, `globalThis`, `fetch`, `WebAssembly`, `Worker`, and any import other than `node:buffer`, `node:crypto` or `node:zlib`. The codec then runs in a separate Node child process with a scratch working directory, a stripped environment, a 512 MB heap cap and a 30-second per-request timeout, so crashes, console output and infinite loops stay inside the child and cannot corrupt the verifier.

## The Cinder case: what is real and what is a fixture

**Cinder is a bundled, transparent demo case, not third-party abandonware and not a real game.** It is a small Python program (`cases/cinder/source/cinder_oracle.py`) that reads and validates `.cind` saves with a 28-byte header, tagged chunks (`META`, `STAT`, `INVT`, `QEST`, optional `SKIL`, `MAPS`), counts, a CRC32 over the body and a few range checks.

The source is public so judges can audit the oracle and the edit readout. It is deliberately withheld from Savant: every scout and the Foreman see only `.cind` bytes. `make_corpus.py` generates 110 training and 8 held-out files deterministically from a fixed seed; `ground-truth.json` exists for maintainers and is never placed in a prompt.

What the recovered codec knows precisely, and what it only approximates:

- **Exact and verified**: the 28-byte header length and offsets, chunk framing, sizes of every chunk, the `STAT` values, `INVT` and `QEST` counts and strides, optional `SKIL`, `MAPS` dimensions and tiles, body length and IEEE CRC32. Round-trip passes on all 118 files. Every corpus file's digest matches `crc32_body`; the parser can also keep an unmatched digest opaque.
- **Semantically clear and verified by edit**: `meta.name` (fixed 16-byte string), `meta.gold` (u32 at META payload offset 30), and appended rows in `quests[]` and `inventory[]`.
- **Named by inference, not tested by the probe**: the schema exposes `meta.character_class`, `meta.level` and `meta.experience`, and the parsed object also carries `meta.trailer_u16_0` and `meta.trailer_u16_1` (not editable in the schema). The fixture's own names for those bytes are class, level, playtime, difficulty, alignment and deaths. In particular, the u32 at payload offset 34 is called `experience` by the codec and `playtime_s` by the oracle, and the bytes at payload offsets 38 and 39 are kept as one u16 (`trailer_u16_0`) rather than split into two u8 fields. For `heldout/000.cind` those bytes are `0x00 0x02`, which the oracle reads as difficulty 0 and alignment chaos (2); the codec reads the same bytes as `512`. Round-trip is still byte-exact.
- **Approximate splits that still round-trip**: the oracle reads header bytes 12–19 as one u64 `created_at`, while the codec splits them into u32 `timestamp` at 12 and u32 `reserved` at 16; bytes 16–19 are zero in all 118 samples. The oracle's 8-byte `INVT` entry is `<HHBBH>` (`item_id`, `qty`, `quality`, `rune`, `durability`), while the codec reads two u16s at offsets 4 and 6 and calls them `durability` and `value`; the parsed field names do not match the fixture's semantics, though the bytes round-trip. The oracle's 6-byte `QEST` entry is `<HBBH>` (`quest_id`, `state`, `progress`, `flags`), while the codec reads an unaligned u16 at offset 3 as `value` and byte 5 as `flags`; its `flags` is only the high byte of the oracle's u16. The schema also marks `map.tiles` as an editable `base64` string, and the codec accepts unknown chunks opaquely. These approximations are disclosed rather than hidden.

This is a proof of mechanism on a controlled case, designed to be reproducible and honest. It does not claim that every real-world format is this tractable. Reliquary accepts other cases through `cases/<slug>/case.json`, sample folders and an oracle command; the hard part in the wild is choosing a dead program whose reader still runs headlessly and whose files are structured enough to recover.

## Reproduce it

Requires Node 20+ and Python 3.11+. There are no npm dependencies. Save your SubQ API key in `SUBQ_API_KEY` or `~/.config/opencode/subq-api-key`.

```bash
node src/cli.mjs pack cases/cinder
node src/cli.mjs swarm cases/cinder --resume --concurrency 1
node src/cli.mjs build cases/cinder --repairs 3
node src/cli.mjs verify cases/cinder
node src/cli.mjs report cases/cinder
node src/cli.mjs inspector cases/cinder
```

`swarm` is resumable and reports are cached under `cases/cinder/out/scouts/`. `build` checkpoints every completed Foreman or repair output under `attempts/round-N.codec.mjs` and `runs/*.receipt.json`, so `--resume` restores the latest saved round and continues without paying for it again. The committed receipts and `build-summary.json` record actual usage for the run in this repo. Running from scratch makes five scout calls, one Foreman call and up to three repair calls, with 80,000 output tokens per call.

### Verify the committed result without an API key

```bash
node src/cli.mjs verify cases/cinder
# [verify] train 110/110 | heldout 8/8 | original app 118/118 | schema fields 13 | edit probe PASS (2 files) | PASS

node src/cli.mjs inspect cases/cinder heldout/000.cind
python cases/cinder/source/cinder_oracle.py inspect cases/cinder/samples/heldout/000.cind
```

### Edit a file from the command line

```bash
node src/cli.mjs mutate cases/cinder \
  --base heldout/000.cind \
  --set meta.name="Wren the Bold" \
  --set meta.gold=777777 \
  --set inventory[0].qty=7 \
  --out cases/cinder/out/mutated-heldout-000.cind
```

This prints the before/after values (re-read from the rebuilt file), the changed-byte count (21), the first changed offset, the original app's validation result and its full JSON readout (`name: "Wren the Bold"`, `gold: 777777`, first inventory `qty: 7`). The edited file is committed at `cases/cinder/out/mutated-heldout-000.cind`, and the mutation record is in `cases/cinder/out/mutations/`. The exact field paths come from the recovered schema in `cases/cinder/out/codec.mjs`; paths outside the schema, absent fields, invalid ranges and edits that produce no byte change are rejected.

### Capture the inspector screenshots

With the inspector running, and Playwright installed somewhere (it is not a Reliquary dependency):

```bash
PLAYWRIGHT_MODULE=/path/to/node_modules/playwright node tools/capture-inspector.mjs
```

It opens `heldout/000.cind` at 1440x900 (2x), fills `meta.name` and `meta.gold`, waits for the original app's readout, and writes `media/inspector-01-heldout-original.png`, `media/inspector-02-heldout-edited.png` and `media/inspector-edit-evidence.json`. The committed evidence shows `ORIGINAL APP ACCEPTS`, `Wren the Bold`, `gold 777,777`, `body_crc32` changing from `cd3ea16e` to `9743f445`, and 20 changed bytes.

### Point it at your own case

Create `cases/<slug>/case.json` with a label and an oracle command, put training files in `cases/<slug>/samples/train/` and held-out files in `samples/heldout/`, then run the same six commands. The oracle script must support `validate <file>` (exit 0 when the original app accepts the file) and `inspect <file>` (print a JSON readout), or adapt `runOracle` and `semanticProbe` in `src/verify.mjs` to the app you have. The edit probe currently looks for a `name` string, a `gold` (or coins/currency) integer and an array of object records; see `findProbeTargets` and `semanticProbe` in `src/verify.mjs`.

## Run the tests

```bash
npm test
```

The tests check the hexdump, pack contents and that `write: false` leaves no output directory; exercise path edits, schema-aware coercion, argument and numeric validation and sample-reference hardening; prove static checks fail closed and the codec child process isolates console noise, exits and timeouts; confirm mutation rejects unknown, absent, out-of-range and no-op edits; assert that the recovered codec passes the full verifier and edit probe; confirm that the oracle accepts real samples and rejects a corrupted one; exercise the inspector's HTTP guards and an accepted edit/build failure; and show that the edit probe fails a stub codec with no semantic fields.

## Limits, stated plainly

- **No small-window ablation was run.** Every prompt really contains the whole corpus, and the API receipts report about 1.78M prompt tokens per call. A retrieval or short-window baseline was not measured, so this repo makes no percentage-loss claim.
- **Held-out files come from the same generator** as training files. They vary values, counts, map sizes and omit the optional `SKIL` chunk, but they are not cross-vendor or cross-version evidence.
- **Cinder's field meanings are partly inferred.** The verified semantic edits are the hero name, gold and appended array rows. The header `created_at` split, the `INVT` and `QEST` record splits, the trailer split and the names `experience` and `trailer_u16_*` are not fully decoded; see the section above.
- **The codec is not a hardened validator, and the static checks are not an OS sandbox.** It recomputes the checksum when it recognises one (all 118 corpus files use `crc32_body`), keeps unknown chunks opaque, and enforces the invariants it observed. The child process isolates crashes and infinite loops and the pattern checks stop embedded-corpus shortcuts, but a determined adversary controlling the codec would need an OS sandbox. This is a recovery result, not a security boundary.
- **The oracle is a fixture.** Byte-exact round-trip and edit proof are against a program built for this demo, not a third-party binary.
- **Scope is structured binary formats of small-to-medium size** whose reader can be run headlessly. Encrypted or heavily transformed payloads would need the codec lens to identify the transform first.
- **Failed attempts are not in the usage totals.** Seven successful calls are receipted and totalled; earlier failed, truncated or network-interrupted attempts returned no usage to save and are listed above. Their details come from development logs that are not committed.

## Repository layout

```text
src/                 pack, Savant client, swarm, build/repair, verifier, mutation, inspector, CLI
web/                 inspector UI (no framework, no build step)
tools/               optional Playwright screenshot and demo-recording tools, plus the music-bed synthesizer
cases/cinder/        demo case: samples, oracle, generator, ground truth
  out/scouts/        five scout reports, API receipts and index
  out/runs/          Foreman and repair receipts with usage
  out/foreman.json   raw Foreman round-0 notes and field descriptions (superseded by repair round 1)
  out/codec.mjs      codec written by Savant (parse, build, schema)
  out/attempts/      round-0 and round-1 codec modules
  out/repair/        repair diagnosis and changes
  out/verification.json
  out/build-summary.json
  out/REPORT.md
  out/corpus.json    pack metadata and hashes (held-out bytes are never in pack.txt)
  out/pack.txt       the exact 3,490,489-character corpus sent to Savant
  out/mutations/     CLI mutation records
  out/mutated-heldout-000.cind
media/               inspector screenshots, edit evidence and the 31-second scored demo film
docs/                design notes, build prompts, demo script
test/                Node test suite
```

## Ethics and contest rules

- Only a self-built, MIT-licensed fixture and its generated samples are used. No malware, no exploits, no access-control bypass, no personal or confidential data.
- No source, docs or answer key enters a prompt. Receipts record prompt hashes and `sourceFilesIncluded: false`.
- The repository is kept public through the winners' announcement: https://github.com/topmember-build/reliquary
- Built with SubQ Savant for the Contextmaxxing Competition. `#BuiltWithSavant #contest`
