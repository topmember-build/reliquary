# Reliquary report: cinder

Generated 2026-12-18T10:22:09.081Z.

## Result

- **PASS** after 2 model call(s)
- Format: **CIND character save container**
- Round-trip: train **110/110**, held out **8/8**
- Original app accepted rebuilt files: **118/118** (byte-identical round-trip; the edit probe below is the writer test)
- Edit probe (fields changed, row added, rebuilt, opened by the original app): **PASS** on 2/2 files
  - train/000.cind: name=Wren the Bold, gold=777777, +1 row; 8161 bytes changed; original app read back {"name":"Wren the Bold","gold":777777}
  - heldout/000.cind: name=Wren the Bold, gold=777777, +1 row; 3760 bytes changed; original app read back {"name":"Wren the Bold","gold":777777}
- Codec: `cases/cinder/out/codec.mjs` sha256 `0df155f7095005c144ee541635b4ecc2d70ff565b989d9d78655d03d5887e409`
- Editable fields exposed: **13**

## Corpus and context

- Training files: 110; held out: 8; raw bytes: 712,578
- Pack: 3,490,489 chars, about 1,745,245 estimated tokens, sent whole to every scout in one request
- Scout calls:
  - container: 18 findings, 18 field hypotheses, 233.7s, 1,797,518 tokens
  - differential: 10 findings, 15 field hypotheses, 221.2s, 1,793,324 tokens
  - semantic: 13 findings, 18 field hypotheses, 247.0s, 1,796,041 tokens
  - codec: 14 findings, 18 field hypotheses, 239.0s, 1,799,750 tokens
  - redteam: 18 findings, 23 field hypotheses, 390.1s, 1,810,224 tokens

## Format notes (Foreman round 0; superseded by repair round 1 where they differ)

> These are the Foreman's round-0 notes from `out/foreman.json`. The shipped codec is repair round 1; see `out/repair/round-1.json` and the README for the corrected field mapping.

CIND is a little-endian chunked character save container. A 28-byte header carries magic, version, flags, sequence id, timestamp, reserved word, body length and a header digest. The body contains META (name, class, and a 14-byte stat trailer), STAT (six u16 values), INVT (count plus 8-byte entries), QEST (count plus 6-byte entries), optional SKIL (u8 count plus 3-byte entries), and terminal MAPS (width, height, width*height tile bytes).

```text
All multi-byte integers are little-endian. The file header is 28 bytes: 0 u8[4] magic CIND; 4 u16 version (observed 3); 6 u16 flags; 8 u32 sequence/id; 12 u32 timestamp; 16 u32 reserved (zero observed); 20 u32 body_length = file_size - 28; 24 u32 header digest/checksum. Chunks start at 28 and run to EOF with no footer. Each chunk is 4 ASCII tag bytes, a u32 payload length, then exactly that many payload bytes, with no padding. Observed order is META, STAT, INVT, QEST, optional SKIL, MAPS; MAPS is terminal. META payload is fixed 42 bytes: 0..15 fixed 16-byte NUL-padded name; 16..27 fixed 12-byte NUL-padded class/title; 28 u16 level; 30 u32 experience; 34 u32 gold; 38 u16 trailer0; 40 u16 trailer1. STAT payload is an even number of u16 values, six in the corpus. INVT payload is u16 count followed by count 8-byte entries, each four u16 fields. QEST payload is u16 count followed by count 6-byte entries: u16 id, u8 state, u16 value, u8 flags. SKIL is optional: u8 count followed by count 3-byte entries: u16 skill_id, u8 level. MAPS payload is u16 width, u16 height, then width*height u8 tiles. Counts, chunk lengths and body_length are recomputed on build. The header digest at offset 24 is matched against standard candidates (CRC32, Adler-32, FNV-1a over body, header+body, zeroed-checksum header+body, and concatenated chunk payloads); when a candidate matches, build recomputes it, otherwise the observed digest is preserved as opaque.
```

## Repair round 1

- Diagnosis: The META trailer was mis-mapped. The previous codec treated trailer offset 2 as experience and offset 6 as gold. In fact, the editable oracle reads gold from trailer offset 2. When the probe edited gold to 777777, build wrote that value into the experience slot at offset 6, while the original gold at offset 2 (165 in train/000.cind) was left unchanged. The corrected mapping is: u16 level at offset 0, u32 gold at offset 2, u32 experience at offset 6, followed by two u16 trailer fields at offsets 10 and 12.
- Changes: Swapped the META trailer mappings for gold and experience in both parseMeta and buildMeta. Gold is the u32 at trailer offset 2 (payload offset 30), and experience is the u32 at trailer offset 6 (payload offset 34). Updated the schema entries to match the corrected layout.

For the committed artifacts, `out/foreman.json` above and `out/build-summary.json` keep the raw Foreman round-0 output, so its format notes still describe the pre-repair META mapping. The shipped module is the repair round above. The `codecSha256` values written at the time record the raw model text; the final module is that repair text trimmed with a trailing newline. New builds hash the normalized module they write.

## Usage

- Scout calls (5): **8,996,857** tokens.
- Build calls (2, Foreman and repair): **3,620,399** tokens.
- Total across 7 completed calls: **12,617,256** tokens.

## Reproduce

```bash
node src/cli.mjs pack cases/cinder
node src/cli.mjs swarm cases/cinder --resume --concurrency 1
node src/cli.mjs build cases/cinder --repairs 3
node src/cli.mjs verify cases/cinder
node src/cli.mjs inspector cases/cinder
node src/cli.mjs mutate cases/cinder --base train/000.cind --set <path>=<value>
```
