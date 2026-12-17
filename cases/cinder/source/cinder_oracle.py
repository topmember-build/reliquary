#!/usr/bin/env python3
"""Cinder, the bundled Reliquary demo case.

Cinder is a small stand-in for a dead app: it reads and validates `.cind`
save files. Its source is public so judges can audit the oracle, but it is
never included in any prompt sent to Savant. Only the `.cind` samples are.

Usage:
    python cinder_oracle.py inspect <file>
    python cinder_oracle.py validate <file>
"""
from __future__ import annotations

import binascii
import hashlib
import json
import struct
import sys
from pathlib import Path

MAGIC = b"CIND"
VERSION = 3
HEADER = struct.Struct("<4sHHIQII")  # 28 bytes
CHUNK = struct.Struct("<4sI")
META = struct.Struct("<16s12sHIIBBH")  # 42 bytes
STAT_NAMES = ("str", "dex", "int", "vit", "luk", "arc")
INVT_ITEM = struct.Struct("<HHBBH")  # 8 bytes
QUEST = struct.Struct("<HBBH")  # 6 bytes
MAP_HEAD = struct.Struct("<HH")  # 4 bytes
FLAG_BITS = ("hardcore", "ironman", "permadeath", "modded")
ALIGNMENTS = ("order", "neutral", "chaos")


class CinderError(ValueError):
    pass


def _text(raw: bytes) -> str:
    return raw.split(b"\x00", 1)[0].decode("utf-8", "replace")


def _flags(value: int) -> list[str]:
    return [name for bit, name in enumerate(FLAG_BITS) if value & (1 << bit)]


def parse(data: bytes) -> dict:
    if len(data) < HEADER.size:
        raise CinderError("file shorter than 28-byte header")
    magic, version, flags, save_id, created_at, body_len, body_crc = HEADER.unpack_from(data, 0)
    if magic != MAGIC:
        raise CinderError("bad magic, expected CIND")
    if version != VERSION:
        raise CinderError(f"unsupported version {version}")
    body = data[HEADER.size:]
    if body_len != len(body):
        raise CinderError("header body_len does not match file size")
    actual_crc = binascii.crc32(body) & 0xFFFFFFFF
    if actual_crc != body_crc:
        raise CinderError("body_crc32 mismatch")

    chunks = {}
    pos = 0
    order = []
    while pos < len(body):
        if pos + CHUNK.size > len(body):
            raise CinderError("truncated chunk header")
        tag_raw, length = CHUNK.unpack_from(body, pos)
        pos += CHUNK.size
        try:
            tag = tag_raw.decode("ascii")
        except UnicodeDecodeError as exc:
            raise CinderError("non-ASCII chunk tag") from exc
        if len(body) - pos < length:
            raise CinderError(f"chunk {tag} runs past end of body")
        payload = body[pos:pos + length]
        pos += length
        if tag in chunks:
            raise CinderError(f"duplicate chunk {tag}")
        chunks[tag] = payload
        order.append(tag)

    required = {"META", "STAT", "INVT", "QEST", "MAPS"}
    missing = required - set(chunks)
    if missing:
        raise CinderError("missing chunks: " + ", ".join(sorted(missing)))
    unknown = set(chunks) - required - {"SKIL"}
    if unknown:
        raise CinderError("unknown chunks: " + ", ".join(sorted(unknown)))

    if len(chunks["META"]) != META.size:
        raise CinderError("META chunk must be 42 bytes")
    name_raw, class_raw, level, gold, playtime, difficulty, alignment, deaths = META.unpack(chunks["META"])
    if difficulty not in (0, 1, 2, 3):
        raise CinderError("difficulty out of range")
    if alignment > 2:
        raise CinderError("alignment out of range")

    stat_raw = chunks["STAT"]
    if len(stat_raw) != 12:
        raise CinderError("STAT chunk must be 12 bytes")
    stats = dict(zip(STAT_NAMES, struct.unpack("<6H", stat_raw)))

    inv_raw = chunks["INVT"]
    if len(inv_raw) < 2:
        raise CinderError("INVT missing count")
    inv_count = struct.unpack_from("<H", inv_raw, 0)[0]
    if len(inv_raw) != 2 + inv_count * INVT_ITEM.size:
        raise CinderError("INVT size does not match count")
    inventory = []
    for i in range(inv_count):
        item_id, qty, quality, rune, durability = INVT_ITEM.unpack_from(inv_raw, 2 + i * 8)
        inventory.append({
            "item_id": item_id,
            "qty": qty,
            "quality": quality,
            "rune": rune,
            "durability": durability,
        })

    quest_raw = chunks["QEST"]
    if len(quest_raw) < 2:
        raise CinderError("QEST missing count")
    quest_count = struct.unpack_from("<H", quest_raw, 0)[0]
    if len(quest_raw) != 2 + quest_count * QUEST.size:
        raise CinderError("QEST size does not match count")
    quests = []
    for i in range(quest_count):
        quest_id, state, progress, qflags = QUEST.unpack_from(quest_raw, 2 + i * 6)
        if state > 3:
            raise CinderError("quest state out of range")
        quests.append({
            "quest_id": quest_id,
            "state": state,
            "progress": progress,
            "flags": qflags,
        })

    skills = []
    if "SKIL" in chunks:
        skill_raw = chunks["SKIL"]
        if len(skill_raw) < 1:
            raise CinderError("SKIL missing count")
        skill_count = skill_raw[0]
        if len(skill_raw) != 1 + skill_count * 3:
            raise CinderError("SKIL size does not match count")
        for i in range(skill_count):
            skill_id, rank = struct.unpack_from("<HB", skill_raw, 1 + i * 3)
            skills.append({"skill_id": skill_id, "rank": rank})

    map_raw = chunks["MAPS"]
    if len(map_raw) < MAP_HEAD.size:
        raise CinderError("MAPS header truncated")
    width, height = MAP_HEAD.unpack_from(map_raw, 0)
    tiles = map_raw[MAP_HEAD.size:]
    if width == 0 or height == 0:
        raise CinderError("map dimensions must be non-zero")
    if len(tiles) != width * height:
        raise CinderError("MAPS tile count does not match width*height")
    if any(t > 9 for t in tiles):
        raise CinderError("tile id out of range")

    return {
        "format": "CIND",
        "version": version,
        "flags": _flags(flags),
        "save_id": save_id,
        "created_at": created_at,
        "body_len": body_len,
        "body_crc32": f"{body_crc:08x}",
        "chunk_order": order,
        "meta": {
            "name": _text(name_raw),
            "class": _text(class_raw),
            "level": level,
            "gold": gold,
            "playtime_s": playtime,
            "difficulty": difficulty,
            "alignment": ALIGNMENTS[alignment],
            "deaths": deaths,
        },
        "stats": stats,
        "inventory": inventory,
        "quests": quests,
        "skills": skills,
        "map": {
            "width": width,
            "height": height,
            "tile_count": len(tiles),
            "tile_sum": sum(tiles),
            "tile_sha256_8": hashlib.sha256(tiles).hexdigest()[:8],
        },
    }


def main(argv: list[str]) -> int:
    if len(argv) != 3 or argv[1] not in ("inspect", "validate"):
        print(__doc__.strip(), file=sys.stderr)
        return 2
    path = Path(argv[2])
    try:
        parsed = parse(path.read_bytes())
    except CinderError as exc:
        print(f"INVALID: {exc}", file=sys.stderr)
        return 1
    if argv[1] == "validate":
        m = parsed["meta"]
        print(f"OK: {m['name']} the {m['class']}, level {m['level']}, {m['gold']} gold, "
              f"{len(parsed['inventory'])} items, {parsed['map']['width']}x{parsed['map']['height']} map")
    else:
        print(json.dumps(parsed, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
