#!/usr/bin/env python3
"""lite2mc: turn a Litematica .litematic into a Bedrock behavior pack (.mcpack).

The pack holds the build cut into <=64-block .mcstructure pieces plus .mcfunction
files that paste every piece with /structure load, so one /function pastes it all.

    python lite2mc.py build.litematic -n mybuild
    python lite2mc.py build.litematic -n mybuild --origin 100 64 -200 --skip-air

Needs Python 3.8+ and numpy. Entities, tile-entity contents (chests, signs) and
waterlogging are NOT carried over.
"""
import argparse
import collections
import gzip
import json
import math
import os
import re
import struct
import sys
import uuid
import zipfile

import numpy as np

# ----------------------------------------------------------------------------
# NBT reading (Java litematic = big endian + gzip; used little endian for checks)
# ----------------------------------------------------------------------------


def _u(fmt, buf, pos):
    return struct.unpack_from(fmt, buf, pos)[0]


def _read(buf, pos, tid, e):
    if tid == 1:
        return _u(e + "b", buf, pos), pos + 1
    if tid == 2:
        return _u(e + "h", buf, pos), pos + 2
    if tid == 3:
        return _u(e + "i", buf, pos), pos + 4
    if tid == 4:
        return _u(e + "q", buf, pos), pos + 8
    if tid == 5:
        return _u(e + "f", buf, pos), pos + 4
    if tid == 6:
        return _u(e + "d", buf, pos), pos + 8
    if tid == 7:
        n = _u(e + "i", buf, pos)
        return np.frombuffer(buf, dtype=np.int8, count=n, offset=pos + 4), pos + 4 + n
    if tid == 8:
        n = _u(e + "H", buf, pos)
        return buf[pos + 2:pos + 2 + n].decode("utf-8", "replace"), pos + 2 + n
    if tid == 9:
        et = buf[pos]
        n = _u(e + "i", buf, pos + 1)
        pos += 5
        if et == 3:
            return np.frombuffer(buf, dtype=e + "i4", count=n, offset=pos), pos + 4 * n
        items = []
        for _ in range(n):
            v, pos = _read(buf, pos, et, e)
            items.append(v)
        return items, pos
    if tid == 10:
        d = {}
        while True:
            t = buf[pos]
            pos += 1
            if t == 0:
                break
            nl = _u(e + "H", buf, pos)
            pos += 2
            name = buf[pos:pos + nl].decode("utf-8", "replace")
            pos += nl
            d[name], pos = _read(buf, pos, t, e)
        return d, pos
    if tid == 11:
        n = _u(e + "i", buf, pos)
        return np.frombuffer(buf, dtype=e + "i4", count=n, offset=pos + 4), pos + 4 + 4 * n
    if tid == 12:
        n = _u(e + "i", buf, pos)
        return np.frombuffer(buf, dtype=e + "i8", count=n, offset=pos + 4), pos + 4 + 8 * n
    raise ValueError("bad NBT tag %d" % tid)


def read_nbt(buf, little=False):
    e = "<" if little else ">"
    if buf[0] != 10:
        raise ValueError("root is not a compound")
    nl = _u(e + "H", buf, 1)
    root, _ = _read(buf, 3 + nl, 10, e)
    return root


# ----------------------------------------------------------------------------
# NBT writing (Bedrock = little endian, uncompressed)
# ----------------------------------------------------------------------------


class T:
    """A typed NBT value: tid is the tag id, v the value."""

    def __init__(self, tid, v):
        self.tid, self.v = tid, v


def _enc(t, out):
    tid, v = t.tid, t.v
    if tid == 1:
        out += struct.pack("<b", int(v))
    elif tid == 3:
        out += struct.pack("<i", v)
    elif tid == 8:
        b = v.encode("utf-8")
        out += struct.pack("<H", len(b)) + b
    elif tid == 9:
        et, items = v
        out += struct.pack("<bi", et, len(items))
        if isinstance(items, np.ndarray):
            out += items.astype("<i4").tobytes()
        else:
            for it in items:
                _enc(it, out)
    elif tid == 10:
        for k, val in v.items():
            kb = k.encode("utf-8")
            out += struct.pack("<bH", val.tid, len(kb)) + kb
            _enc(val, out)
        out += b"\x00"
    else:
        raise ValueError(tid)


def encode_root(compound):
    out = bytearray(b"\x0a\x00\x00")
    _enc(compound, out)
    return bytes(out)


def py_to_state(v):
    if isinstance(v, bool):
        return T(1, v)
    if isinstance(v, int):
        return T(3, v)
    return T(8, str(v))


# ----------------------------------------------------------------------------
# Java block state -> Bedrock block (name + states)
# ----------------------------------------------------------------------------

DIR4 = {"east": 0, "west": 1, "south": 2, "north": 3}
WOODS = {"oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove",
         "cherry", "bamboo", "crimson", "warped", "pale_oak"}

# Java full-block name -> Bedrock name, where they differ
NAME_MAP = {
    "bricks": "brick_block", "nether_bricks": "nether_brick",
    "red_nether_bricks": "red_nether_brick", "end_stone_bricks": "end_bricks",
    "terracotta": "hardened_clay", "dirt_path": "grass_path", "cobweb": "web",
    "slime_block": "slime", "sugar_cane": "reeds", "lily_pad": "waterlily",
    "melon": "melon_block", "cave_air": "air", "void_air": "air",
}

# slab stem -> Java full block used when a slab is type=double
SLAB_FULL = {"quartz": "quartz_block", "purpur": "purpur_block", "brick": "bricks",
             "nether_brick": "nether_bricks", "stone_brick": "stone_bricks",
             "mud_brick": "mud_bricks", "end_stone_brick": "end_stone_bricks",
             "red_nether_brick": "red_nether_bricks"}

CONN_OK = ("_fence", "_pane", "_bars")   # Bedrock recomputes these connections itself
ALWAYS_SILENT = {"waterlogged", "snowy"}


def double_slab_full(base):
    stem = base[:-5]
    if stem in SLAB_FULL:
        return SLAB_FULL[stem]
    if stem in WOODS:
        return stem + "_planks"
    if stem.endswith("_brick"):
        return stem + "s"
    return stem


def convert_state(name, props, user_map, notes):
    """Return (bedrock_name, states_dict). notes collects things worth testing."""
    ns, _, base = name.rpartition(":")
    ns = ns or "minecraft"
    key = "%s:%s" % (ns, base)
    skey = key + "[" + ",".join("%s=%s" % kv for kv in sorted(props.items())) + "]"
    for k in (skey, key):
        if k in user_map:
            u = user_map[k]
            return u["name"], dict(u.get("states", {}))

    states, handled = {}, set()
    if base.endswith("_stairs"):
        states = {"weirdo_direction": DIR4.get(props.get("facing", "east"), 0),
                  "upside_down_bit": props.get("half") == "top"}
        handled = {"facing", "half", "shape"}
    elif base.endswith("_slab"):
        t = props.get("type", "bottom")
        if t == "double":
            full = double_slab_full(base)
            base = NAME_MAP.get(full, full)
            notes["double slab -> full block"].add("%s -> %s" % (key, base))
        else:
            states = {"top_slot_bit": t == "top"}
        handled = {"type"}
    elif base.endswith("_trapdoor"):
        states = {"direction": DIR4.get(props.get("facing", "east"), 0),
                  "open_bit": props.get("open") == "true",
                  "upside_down_bit": props.get("half") == "top"}
        handled = {"facing", "half", "open"}
        notes["trapdoor direction (unverified)"].add(key)
    elif "axis" in props:
        states = {"pillar_axis": props["axis"]}
        handled = {"axis"}
        if base.endswith(("_log", "_wood", "_stem", "_hyphae")):
            notes["log/wood naming (test in-game)"].add(key)

    base = NAME_MAP.get(base, base)
    silent = set(handled) | ALWAYS_SILENT
    if base.endswith(CONN_OK) or key.endswith(CONN_OK):
        silent |= {"north", "east", "south", "west", "up"}
    left = set(props) - silent
    if left:
        notes["properties dropped"].add("%s: %s" % (key, ",".join(sorted(left))))
    return "minecraft:" + base, states


# ----------------------------------------------------------------------------
# Litematic -> dense grid
# ----------------------------------------------------------------------------

AIR_NAMES = {"minecraft:air", "minecraft:cave_air", "minecraft:void_air"}


def region_box(r):
    mins, dims = [], []
    for a in "xyz":
        p, s = r["Position"][a], r["Size"][a]
        mins.append(p + s + 1 if s < 0 else p)
        dims.append(abs(s))
    return mins, dims


def unpack_run(longs, bits, start, count):
    """Read `count` packed values starting at entry `start` (values may span longs)."""
    u64 = np.uint64
    bitpos = np.arange(start, start + count, dtype=u64) * u64(bits)
    li = (bitpos >> u64(6)).astype(np.int64)
    off = bitpos & u64(63)
    mask = u64((1 << bits) - 1)
    v = (longs[li] >> off) & mask
    spill = (off + u64(bits)) > u64(64)
    if spill.any():
        hi = longs[np.minimum(li[spill] + 1, len(longs) - 1)]
        v[spill] |= (hi << (u64(64) - off[spill])) & mask
    return v.astype(np.int64)


def load_grid(root):
    regions = root["Regions"]
    gkey, gpal = {}, []

    def gid(name, props):
        if name in AIR_NAMES:
            return 0
        k = (name, tuple(sorted(props.items())))
        if k not in gkey:
            gkey[k] = len(gpal) + 1
            gpal.append((name, dict(props)))
        return gkey[k]

    boxes = {}
    lo, hi = [1 << 60] * 3, [-(1 << 60)] * 3
    luts = {}
    for rn, r in regions.items():
        mins, dims = region_box(r)
        boxes[rn] = (mins, dims)
        for i in range(3):
            lo[i] = min(lo[i], mins[i])
            hi[i] = max(hi[i], mins[i] + dims[i])
        luts[rn] = [gid(p["Name"], p.get("Properties", {})) for p in r["BlockStatePalette"]]
    W, H, L = (hi[i] - lo[i] for i in range(3))
    dtype = np.uint16 if len(gpal) < 65000 else np.uint32
    grid = np.zeros((W, H, L), dtype=dtype)

    for rn, r in regions.items():
        (mx, my, mz), (X, Y, Z) = boxes[rn]
        lut = np.array(luts[rn], dtype=dtype)
        longs = np.ascontiguousarray(r["BlockStates"]).astype(np.int64).view(np.uint64)
        bits = max(2, (len(lut) - 1).bit_length())
        ox, oy, oz = mx - lo[0], my - lo[1], mz - lo[2]
        for y in range(Y):
            if len(lut) == 1:
                v = np.zeros(Z * X, dtype=np.int64)
            else:
                v = unpack_run(longs, bits, y * Z * X, Z * X)
            g = lut[v].reshape(Z, X).T          # -> (X, Z)
            view = grid[ox:ox + X, oy + y, oz:oz + Z]
            m = g != 0
            view[m] = g[m]
    return grid, gpal, lo


# ----------------------------------------------------------------------------
# Output
# ----------------------------------------------------------------------------


def tile_bytes(sub, bedrock, version, skip_air):
    sx, sy, sz = sub.shape
    ids, inv = np.unique(sub.ravel(), return_inverse=True)
    inv = inv.reshape(-1).astype(np.int64)
    if skip_air and ids[0] == 0:
        idx, ids = inv - 1, ids[1:]
    else:
        idx = inv
    entries = []
    for g in ids:
        name, states = bedrock[int(g)]
        entries.append(T(10, {"name": T(8, name),
                              "states": T(10, {k: py_to_state(v) for k, v in states.items()}),
                              "version": T(3, version)}))
    n = sx * sy * sz
    doc = T(10, {
        "format_version": T(3, 1),
        "size": T(9, (3, [T(3, sx), T(3, sy), T(3, sz)])),
        "structure_world_origin": T(9, (3, [T(3, 0), T(3, 0), T(3, 0)])),
        "structure": T(10, {
            "block_indices": T(9, (9, [T(9, (3, idx.astype(np.int32))),
                                       T(9, (3, np.full(n, -1, dtype=np.int32)))])),
            "entities": T(9, (10, [])),
            "palette": T(10, {"default": T(10, {
                "block_palette": T(9, (10, entries)),
                "block_position_data": T(10, {})})}),
        }),
    })
    return encode_root(doc)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("-n", "--name", help="pack/namespace name (default: file name)")
    ap.add_argument("-o", "--out", default="out")
    ap.add_argument("--tile", type=int, default=64, help="max piece size per axis (default 64)")
    ap.add_argument("--origin", type=int, nargs=3, metavar=("X", "Y", "Z"),
                    help="paste at these absolute coords (min corner); default is relative to you")
    ap.add_argument("--skip-air", action="store_true",
                    help="don't overwrite existing blocks with air (uses -1 indices)")
    ap.add_argument("--blockmap", help="JSON overrides: {\"minecraft:x[prop=val]\": {\"name\":..., \"states\":{...}}}")
    ap.add_argument("--block-version", type=int, default=18153475,
                    help="block palette version int (default 18153475 = 1.21.0.3)")
    a = ap.parse_args()

    name = re.sub(r"[^a-z0-9_]", "_", (a.name or os.path.splitext(os.path.basename(a.input))[0]).lower())
    user_map = json.load(open(a.blockmap)) if a.blockmap else {}

    root = read_nbt(gzip.decompress(open(a.input, "rb").read()))
    grid, gpal, lo = load_grid(root)
    W, H, L = grid.shape
    print("Build: %d x %d x %d (x,y,z), %d block types, %d non-air blocks"
          % (W, H, L, len(gpal), int(np.count_nonzero(grid))))

    notes = collections.defaultdict(set)
    bedrock = {0: ("minecraft:air", {})}
    for i, (n, p) in enumerate(gpal, 1):
        bedrock[i] = convert_state(n, p, user_map, notes)

    pack = os.path.join(a.out, name + "_pack")
    sdir = os.path.join(pack, "structures", name)
    fdir = os.path.join(pack, "functions", name)
    os.makedirs(sdir, exist_ok=True)
    os.makedirs(fdir, exist_ok=True)

    T_ = a.tile
    lines, cols, count = [], collections.defaultdict(list), 0
    for ix in range(math.ceil(W / T_)):
        for iz in range(math.ceil(L / T_)):
            for iy in range(math.ceil(H / T_)):
                x0, y0, z0 = ix * T_, iy * T_, iz * T_
                sub = grid[x0:x0 + T_, y0:y0 + T_, z0:z0 + T_]
                if not sub.any():
                    continue
                pid = "c_%d_%d_%d" % (ix, iy, iz)
                with open(os.path.join(sdir, pid + ".mcstructure"), "wb") as f:
                    f.write(tile_bytes(sub, bedrock, a.block_version, a.skip_air))
                if a.origin:
                    pos = "%d %d %d" % (a.origin[0] + x0, a.origin[1] + y0, a.origin[2] + z0)
                else:
                    pos = "~%d ~%d ~%d" % (x0, y0, z0)
                line = "structure load %s:%s %s" % (name, pid, pos)
                lines.append(line)
                cols["%d_%d" % (ix, iz)].append(line)
                count += 1
    with open(os.path.join(fdir, "load_all.mcfunction"), "w") as f:
        f.write("\n".join(lines) + "\n")
    for c, ls in cols.items():
        with open(os.path.join(fdir, "col_%s.mcfunction" % c), "w") as f:
            f.write("\n".join(ls) + "\n")

    # ticking areas (<=128-block squares) keep the build's chunks loaded while pasting
    add, rem, S, i = [], [], 128, 0
    for x0 in range(0, W, S):
        for z0 in range(0, L, S):
            x1, z1 = min(x0 + S, W) - 1, min(z0 + S, L) - 1
            i += 1
            if a.origin:
                p = (a.origin[0] + x0, a.origin[1], a.origin[2] + z0, a.origin[0] + x1, a.origin[1], a.origin[2] + z1)
                p = "%d %d %d %d %d %d" % p
            else:
                p = "~%d ~ ~%d ~%d ~ ~%d" % (x0, z0, x1, z1)
            add.append("tickingarea add %s %s_%d" % (p, name, i))
            rem.append("tickingarea remove %s_%d" % (name, i))
    for fn, ls in (("ticking_on", add), ("ticking_off", rem)):
        with open(os.path.join(fdir, fn + ".mcfunction"), "w") as f:
            f.write("\n".join(ls) + "\n")

    def u5(s):
        return str(uuid.uuid5(uuid.NAMESPACE_URL, "lite2mc:%s:%s" % (name, s)))

    manifest = {"format_version": 2,
                "header": {"name": name, "description": "lite2mc import of %s" % os.path.basename(a.input),
                          "uuid": u5("header"), "version": [1, 0, 0], "min_engine_version": [1, 20, 0]},
                "modules": [{"type": "data", "uuid": u5("data"), "version": [1, 0, 0]}]}
    with open(os.path.join(pack, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)

    mcpack = os.path.join(a.out, name + ".mcpack")
    with zipfile.ZipFile(mcpack, "w", zipfile.ZIP_DEFLATED) as z:
        for d, _, fs in os.walk(pack):
            for fn in fs:
                full = os.path.join(d, fn)
                z.write(full, os.path.relpath(full, pack))

    print("Wrote %d pieces -> %s" % (count, mcpack))
    for title, items in notes.items():
        items = sorted(items)
        print("\n[%s] %d" % (title, len(items)))
        for it in items[:15]:
            print("   ", it)
        if len(items) > 15:
            print("    ... +%d more" % (len(items) - 15))
    where = "at %d %d %d" % tuple(a.origin) if a.origin else "standing on the build's lowest west/north corner block"
    print("\nIn Minecraft: import the .mcpack, add it as a Behavior Pack to your world (cheats on), then run")
    print("    /function %s/ticking_on" % name)
    print("    /function %s/load_all   (%s)" % (name, where))
    print("    /function %s/ticking_off   (when done)" % name)
    print("If pieces are missing, walk to the middle of the build and run load_all again.")


if __name__ == "__main__":
    main()
