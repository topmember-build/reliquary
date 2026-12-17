# Reliquary demo film: 52-second cut

Format: 1920x1080 or 1280x720, 25 fps, burned-in captions. Record only the running app and terminal. No mockups, no stock footage. The numbers below are the actual committed values from `out/cinder/verification.json`, `out/cinder/build-summary.json`, the receipts and `media/inspector-edit-evidence.json`.

## Cues

| # | In | Out | Visual | On-screen caption | Voiceover |
|---|---:|---:|---|---|---|
| 1 | 0:00.0 | 0:04.5 | File explorer / slideshow of `.cind` samples and the dead Cinder case label | A dead app left 118 save files behind. No source. No docs. | A dead app left these behind. No source. No docs. |
| 2 | 0:04.5 | 0:11.0 | Terminal: pack stats, then the five scout labels | 110 files. 1.78M input tokens per scout. One request each. No retrieval. | We gave Savant all 110 files in one request per scout. |
| 3 | 0:11.0 | 0:16.5 | Five scout cards, one lens each: container, differential, semantic, codec, red team | Five lenses. The whole corpus in every call. | Five lenses. Container. Difference. Meaning. Codec. Red team. |
| 4 | 0:16.5 | 0:25.0 | Inspector opens `heldout/000.cind`; recovered format fills the right panel; terminal verify line flashes | 13 fields recovered. 110/110 train, 8/8 held out. Byte-exact. | The foreman wrote a parser, a writer and a schema. One repair fixed the gold offset. It round-trips every training file, and all eight held-out files it never saw. |
| 5 | 0:25.0 | 0:30.0 | Inspector edit: `meta.name` becomes Wren the Bold, `meta.gold` becomes 777777; amber changed bytes light up in the hex view | Edit the hero's name and gold. Watch the bytes move. | Now edit a file from the held-out set. Change the hero's name and gold. |
| 6 | 0:30.0 | 0:39.0 | Oracle dock turns green: ORIGINAL APP ACCEPTS; oracle readout shows Wren the Bold, gold 777,777, level 18, items 19 | 20 bytes changed. Header CRC recomputed. | The builder recomputes the checksum and counts, and writes the file. The original app opens it. No source, no spec, no patch to the app. |
| 7 | 0:39.0 | 0:46.0 | Terminal: `verify` PASS line and the oracle `validate` output for `mutated-heldout-000.cind` | Train 110/110. Held out 8/8. Original app accepts 118/118. 12.6M tokens, 7 calls. | Round-trip proof, held-out proof, and an accepted edit. Twelve and a half million tokens for the whole run. |
| 8 | 0:46.0 | 0:52.0 | End card: RELIQUARY wordmark, repo URL, "Point it at a folder. Get the format back." | github.com/topmember-build/reliquary · #BuiltWithSavant #contest | Reliquary. Point it at a folder. Get the format back. |

## Pre-roll checklist

1. Run `node src/cli.mjs verify cases/cinder` and confirm `PASS`.
2. Start `node src/cli.mjs inspector cases/cinder`; load `heldout/000.cind` in the browser.
3. Edit `meta.name` to `Wren the Bold` and `meta.gold` to `777777`. Do not add a row in the live shot: adding a row changes the length, and the index-wise diff highlights the shifted tail. Use the CLI mutation for the appended-row proof instead.
4. Confirm the amber changed-byte highlight is visible and the oracle badge reads ORIGINAL APP ACCEPTS. The expected changed offsets are 24-27 (header CRC32), 36-48 (name), 66-68 (gold): 20 bytes.
5. Run `python cases/cinder/source/cinder_oracle.py validate cases/cinder/out/mutated-heldout-000.cind` and `inspect` on it to show the edited name, gold and inventory quantity.
6. Hide notifications, browser bookmarks bar and unrelated tabs. Use a 1440x900 browser viewport; the layout is built for it.
7. Keep the terminal font large enough to read at 720p.

## Edits to perform

| Field path | Original on `heldout/000.cind` | Edited |
|---|---|---|
| `meta.name` | `Elowen` | `Wren the Bold` |
| `meta.gold` | `2973` | `777777` |

If a later codec renames these fields, use the actual paths from `cases/cinder/out/codec.mjs` and `out/foreman.json`.

## Truth rules

- Do not say "human-reviewed", "hand-checked" or "lying".
- Say Cinder is a bundled fixture if the target is discussed; do not imply it is third-party abandonware.
- Do not claim formats outside the corpus are supported.
- Do not claim a retrieval-baseline loss unless the saved baseline run shows it. If no baseline run is shown, say only that the entire corpus goes into one request with no retrieval.
- Say "the original app accepts the rebuilt file" only when the oracle command returned success in that run.
- Do not claim difficulty and alignment are decoded as separate fields. The codec keeps those bytes as one u16.
