# Reliquary design notes

## One line

Point Reliquary at the last files a dead program ever wrote. A swarm recovers the missing format, lets you edit typed schema fields, and writes a new file the original unmodified program opens.

## The gap

Legacy game saves, instrument configs, CAD exports and abandoned project files are locked because the specification is gone. Existing format tools (file magic, binwalk, Kaitai Struct) are powerful, but a human still has to notice the structure and write the grammar.

A format is not a local pattern. It is a set of invariants spread across a corpus: a rare optional chunk in a handful of files, a count that predicts the length of a variable array, a checksum over a remote payload, a map blob whose dimensions live hundreds of bytes earlier. A retrieval window sees plausible local structure and misses the invariant that only appears when the whole corpus is in view.

That is the long-context gate in the Contextmaxxing Competition. Reliquary is built to pass it: every scout reads the **complete training corpus** in one request, with no chunking and no vector search.

## How it works

1. **Pack** (`src/pack.mjs`)
   Turn every training file into a byte-accurate hexdump with ASCII and a file index. Absolute byte offsets are the coordinate system. Held-out files are never placed in the pack.

2. **Swarm** (`src/swarm.mjs`)
   Five Savant calls, each carrying the same full corpus with a different lens:
   - **Container Scout**: magic, version, flags, header fields, lengths, checksums, chunk directory, optional chunks.
   - **Differential Scout**: files that differ to localize variable fields, strings, counts, record strides, map dimensions.
   - **Semantic Scout**: names every field and record from strings, ranges and correlations.
   - **Codec Scout**: checksums, length and count invariants, endianness, bitfields, fields that must be recomputed.
   - **Red-team Scout**: rare variants, zero counts, optional sections, places a naive parser breaks.

   Each returns strict JSON: findings with absolute offsets, field hypotheses with sizes and evidence, and open questions. Reports and raw API receipts are stored in `cases/<case>/out/scouts/`.

3. **Foreman** (`src/build.mjs`)
   A sixth Savant call sees all five reports **and the complete corpus** and writes:
   - a human-readable format description,
   - an editable field schema,
   - `cases/<case>/out/codec.mjs`, an ESM module exporting `parse(buffer)`, `build(fields)` and `schema`.

4. **Deterministic verifier** (`src/verify.mjs`)
   No model involved. For every training and held-out file:
   - `parse` must return plain JSON-serializable data,
   - `build(parse(buf))` must equal `buf` byte-for-byte,
   - the untouched original app must accept the rebuilt file.

   It then runs an **edit probe** on one training file and one held-out file: change the hero name and gold, append a cloned row to an array (inventory, quests or skills), rebuild, and ask the untouched original app to validate and read the new file back. A codec that copies lengths, counts or checksums instead of recomputing them passes a pure round-trip but fails here. The probe only nudges qty/quantity/count on the cloned row; enum-like fields keep their original values so the probe tests the codec rather than inventing an out-of-range enum.

   Static checks reject per-file lookup tables, embedded hashes, a long embedded base64 literal, dynamic imports, `require`, `process`, `globalThis`, `fetch`, `WebAssembly`, `Worker`, disallowed imports and sample filenames. The codec runs in a separate child process with a scratch cwd, a stripped environment and a per-request timeout, and any static finding fails closed. Failures, byte diffs and oracle errors feed a repair round; the model never weakens the gate.

5. **Mutation proof** (`src/mutate.mjs`, `src/inspector.mjs`)
   A round-trip can be faked with a pass-through. An edit cannot. The inspector changes semantic fields, rebuilds the file, highlights changed bytes, and hands the result to the original app. If the app opens it and displays the new values, the recovered schema and writer are doing real work. The edit probe also runs headlessly and automatically inside `verify`.

## Proof chain

| Claim | How it is proved |
|---|---|
| Recovered layout is byte-exact | `parse` then `build` equals every training file, including the original app's validation |
| It generalises beyond the prompt | 8 held-out files never shown to Savant: different counts, large maps, and the optional SKIL chunk absent |
| The writer is not a copy | Fields are mutated, checksums and counts are recomputed by `build`, changed bytes are shown |
| The original app accepts new files | Untouched oracle reads the mutated file and prints the edited values |
| The model did not read the source | Prompt pack contains only `.cind` samples; source and ground truth live in `cases/<case>/source/` and are excluded from every prompt; receipts record prompt hashes |
| Long context is doing the work | The whole corpus is in every scout and Foreman request: 1,776,867 to 1,776,963 prompt tokens per scout as reported by the API on Cinder. No retrieval and no chunking. A small-window ablation was not run, so no loss number is claimed. |

## Result on Cinder

The committed run passed end to end:

- 110/110 training files and 8/8 held-out files round-trip byte-for-byte; the untouched oracle accepts all 118 rebuilt files.
- The edit probe (name, gold, appended array row, rebuilt, validated, read back) passes on `train/000.cind` and `heldout/000.cind`.
- 13 schema fields, codec sha256 `0df155f7095005c144ee541635b4ecc2d70ff565b989d9d78655d03d5887e409`.
- Seven long-context calls completed (five scouts, one Foreman, one repair), 12,617,256 tokens total from API receipts. The Foreman codec round 0 passed round-trip and oracle validation but wrote `gold` into the wrong u32 of the META trailer; repair round 1 swapped the two u32s and passed everything.
- The repair and the exact token table are in the README. Failed, truncated and network-interrupted attempts are excluded from the totals and listed there.

## What is real and what is a fixture

The bundled **Cinder** case is a reproducible stand-in for a dead app. Its format and oracle are intentionally public so judges can audit the proof, and its source is deliberately withheld from the model. It is not a claim that every real-world format is this tractable.

Reliquary is designed for real files too: point `cases/<your-case>` at samples and an oracle command. The hard part in the wild is picking a target whose reader can be run headlessly as a validator and whose format has structured, discoverable regions. The honest scope is **structured binary formats of small-to-medium size whose reader you can still run**. Formats with encrypted or heavily transformed payloads need the codec lens to identify a standard transform first.

## Contest fit

- **Use of long context**: whole corpus in every scout call and the Foreman call; global invariants, counts and checksums; no retrieval.
- **Technical execution**: deterministic pass/fail gate; byte diffs; held-out files; untouched oracle; no cherry-picked screenshots.
- **Usefulness**: digital preservation, legacy migration, data recovery, security research; a CLI plus visual inspector anyone can point at a folder.
- **Originality**: most entries are audits or doc Q&A. Reliquary writes files a dead program accepts, with an interactive surface.

## Limits to state plainly

- The held-out set comes from the same generator as the training set (different values, counts and map sizes, and no optional SKIL chunk in the held-out split). Cross-vendor generalisation is not claimed.
- The Cinder oracle is a bundled fixture, not third-party abandonware. A real-target run is the next step.
- No small-window or retrieval baseline was measured. The long-context claim rests on the actual prompt size per request, not on an ablation.
- The codec is verified on observed structure. Inputs with unknown chunks or fields outside the corpus may be rejected unless the codec keeps opaque bytes.
- The recovered codec leaves part of the format approximate: header bytes 12-19 are one u64 `created_at` in the oracle but two u32s in the codec, the `INVT` and `QEST` record splits do not match the fixture's field names, the u32 at META payload offset 34 is named `experience` (the fixture calls it playtime), and difficulty/alignment bytes are kept as one u16. Gold, name, chunk structure, arrays and CRC are exact and verified by edits.

## Ethics and rules

- Only permissively licensed samples or self-built fixtures.
- No malware, no exploits, no bypassing access controls, no personal data.
- Public repository kept public through winners' announcement; README states how Savant is used.
- Do not describe reviews as human or hand-checked unless they are; findings here are deterministic verifier results and model receipts.
