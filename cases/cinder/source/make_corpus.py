#!/usr/bin/env python3
"""Generate the Cinder demo corpus and a ground-truth manifest.

Everything here is fixture-only. It is never shown to Savant. The manifest in
`source/ground-truth.json` exists so the maintainers can check semantic edits;
the model sees only `.cind` bytes.
"""
from __future__ import annotations

import binascii
import json
import random
import struct
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SAMPLES = ROOT / "samples"
MAGIC = b"CIND"
VERSION = 3
HEADER = struct.Struct("<4sHHIQII")
CHUNK = struct.Struct("<4sI")
META = struct.Struct("<16s12sHIIBBH")
INVT_ITEM = struct.Struct("<HHBBH")
QUEST = struct.Struct("<HBBH")

FIRST = ["Aria", "Bram", "Corin", "Dax", "Elowen", "Fenn", "Galen", "Hesper", "Ilya", "Jora",
         "Kael", "Liora", "Morrow", "Nyx", "Orin", "Perrin", "Quill", "Rook", "Sable", "Tamsin",
         "Ulric", "Vesper", "Wren", "Xander", "Yara", "Zephyr", "Briar", "Cinder", "Dorian", "Ember"]
EPITHET = ["", "", "", "the Bold", "of the Vale", "Ashborn", "the Quiet", "Duskwalker", "the Elder",
           "Sunward", "the Grey", "Hollowmark", "the Younger", "Stormhand"]
CLASSES = ["Ranger", "Warden", "Alchemist", "Runecaster", "Duelist", "Cartographer", "Monk",
           "Lorekeeper", "Witch", "Sentinel", "Tinker", "Shade"]
ALIGNMENTS = ("order", "neutral", "chaos")
FLAG_BITS = ("hardcore", "ironman", "permadeath", "modded")


def cstr(text: str, size: int) -> bytes:
    raw = text.encode("utf-8")
    if len(raw) > size:
        raw = raw[:size]
    return raw + b"\x00" * (size - len(raw))


def chunk(tag: str, payload: bytes) -> bytes:
    return CHUNK.pack(tag.encode("ascii"), len(payload)) + payload


def make_save(rng: random.Random, index: int, save_id: int, created: int, big: bool = False) -> tuple[bytes, dict]:
    name = rng.choice(FIRST)
    if rng.random() < 0.55:
        name += " " + rng.choice(EPITHET)
    cls = rng.choice(CLASSES)
    level = rng.randint(1, 60)
    gold = rng.choice([0, rng.randint(5, 900), rng.randint(900, 90000)])
    playtime = rng.randint(60, 900_000)
    difficulty = rng.randint(0, 3)
    alignment = rng.randint(0, 2)
    deaths = rng.choice([0, 0, rng.randint(1, 30)])
    flag_value = 0
    for bit in range(4):
        if rng.random() < (0.12 if bit < 3 else 0.05):
            flag_value |= 1 << bit

    meta = META.pack(cstr(name, 16), cstr(cls, 12), level, gold, playtime, difficulty, alignment, deaths)

    stats = [rng.randint(3, 40) for _ in range(6)]
    stat_payload = struct.pack("<6H", *stats)

    inv_count = rng.choice([0, rng.randint(1, 20), rng.randint(4, 16)])
    inv = [struct.pack("<H", inv_count)]
    inventory = []
    for _ in range(inv_count):
        item_id = rng.randint(1, 240)
        qty = rng.choice([1, 1, 2, rng.randint(1, 40)])
        quality = rng.randint(0, 4)
        rune = rng.choice([0, 0, rng.randint(1, 12)])
        durability = rng.randint(0, 1000)
        inv.append(INVT_ITEM.pack(item_id, qty, quality, rune, durability))
        inventory.append({"item_id": item_id, "qty": qty, "quality": quality, "rune": rune, "durability": durability})
    inv_payload = b"".join(inv)

    quest_count = rng.choice([0, rng.randint(1, 10)])
    quests = [struct.pack("<H", quest_count)]
    q_truth = []
    for _ in range(quest_count):
        quest_id = rng.randint(1, 400)
        state = rng.randint(0, 3)
        progress = rng.randint(0, 100)
        flags = rng.choice([0, 0, 1, 2, 4, rng.randint(0, 15)])
        quests.append(QUEST.pack(quest_id, state, progress, flags))
        q_truth.append({"quest_id": quest_id, "state": state, "progress": progress, "flags": flags})
    quest_payload = b"".join(quests)

    skill_payload = None
    skills = []
    if rng.random() < 0.22 or index in (0, 7, 19):
        skill_count = rng.randint(1, 6)
        parts = [struct.pack("<B", skill_count)]
        for _ in range(skill_count):
            skill_id = rng.randint(1, 80)
            rank = rng.randint(0, 12)
            parts.append(struct.pack("<HB", skill_id, rank))
            skills.append({"skill_id": skill_id, "rank": rank})
        skill_payload = b"".join(parts)

    if big:
        width, height = rng.randint(120, 140), rng.randint(90, 110)
    else:
        width, height = rng.randint(56, 104), rng.randint(56, 104)
    tiles = bytes(rng.choice([0, 0, 1, 1, 1, 2, 2, 3, 4, 5, 6, 7, 8, 9]) if rng.random() < 0.15 else
                  rng.randint(0, 9) for _ in range(width * height))
    map_payload = struct.pack("<HH", width, height) + tiles

    body = b"".join([
        chunk("META", meta),
        chunk("STAT", stat_payload),
        chunk("INVT", inv_payload),
        chunk("QEST", quest_payload),
    ])
    if skill_payload is not None:
        body += chunk("SKIL", skill_payload)
    body += chunk("MAPS", map_payload)

    header = HEADER.pack(MAGIC, VERSION, flag_value, save_id, created, len(body), binascii.crc32(body) & 0xFFFFFFFF)
    truth = {
        "name": name, "class": cls, "level": level, "gold": gold,
        "flags": [name for bit, name in enumerate(FLAG_BITS) if flag_value & (1 << bit)],
        "inventory": inventory, "quests": q_truth, "skills": skills,
        "map": {"width": width, "height": height},
    }
    return header + body, truth


def main() -> None:
    rng = random.Random(0xC1D3)
    (SAMPLES / "train").mkdir(parents=True, exist_ok=True)
    (SAMPLES / "heldout").mkdir(parents=True, exist_ok=True)
    truth = {"train": {}, "heldout": {}}
    next_id = 120_000
    for split, count in (("train", 110), ("heldout", 8)):
        for i in range(count):
            # Held-out gets a few unusual-but-valid saves: big map, zero items, late arrival.
            big = split == "heldout" and i in (2, 5)
            save_id = next_id
            next_id += rng.randint(1, 37)
            created = 1_700_000_000 + rng.randint(0, 66_000_000)
            blob, info = make_save(rng, i + (0 if split == "train" else 500), save_id, created, big=big)
            rel = f"{split}/{i:03d}.cind"
            (SAMPLES / rel).write_bytes(blob)
            truth[split][rel] = info
    (ROOT / "source" / "ground-truth.json").write_text(json.dumps(truth, indent=1), encoding="utf-8")
    sizes = [p.stat().st_size for p in (SAMPLES / "train").glob("*.cind")]
    print(f"train: {len(sizes)} files, {sum(sizes)} bytes, avg {sum(sizes)/len(sizes):.0f}")
    h = [p.stat().st_size for p in (SAMPLES / "heldout").glob("*.cind")]
    print(f"heldout: {len(h)} files, {sum(h)} bytes")


if __name__ == "__main__":
    main()
