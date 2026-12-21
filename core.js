/*
 * lite2mc core: Litematica (.litematic) -> Minecraft Bedrock behavior pack (.mcpack)
 * Dependency-free. Runs in modern browsers and Node 18+.
 * Output: <=64-block .mcstructure pieces + .mcfunction files that paste them.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Lite2MC = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const tick = () => new Promise((r) => setTimeout(r, 0));

  async function pipe(u8, stream) {
    const out = new Blob([u8]).stream().pipeThrough(stream);
    return new Uint8Array(await new Response(out).arrayBuffer());
  }

  // ---------------------------------------------------------------- NBT read
  function readNBT(buf) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let pos = 0;
    const str = () => {
      const n = dv.getUint16(pos); pos += 2;
      const s = dec.decode(buf.subarray(pos, pos + n)); pos += n;
      return s;
    };
    function read(t) {
      switch (t) {
        case 1: return dv.getInt8(pos++);
        case 2: { const v = dv.getInt16(pos); pos += 2; return v; }
        case 3: { const v = dv.getInt32(pos); pos += 4; return v; }
        case 4: { const v = dv.getBigInt64(pos); pos += 8; return v; }
        case 5: { const v = dv.getFloat32(pos); pos += 4; return v; }
        case 6: { const v = dv.getFloat64(pos); pos += 8; return v; }
        case 7: { const n = dv.getInt32(pos); pos += 4; const v = buf.subarray(pos, pos + n); pos += n; return v; }
        case 8: return str();
        case 9: {
          const et = buf[pos++]; const n = dv.getInt32(pos); pos += 4;
          const items = [];
          for (let i = 0; i < n; i++) items.push(read(et));
          return items;
        }
        case 10: {
          const d = {};
          for (;;) {
            const tt = buf[pos++];
            if (tt === 0) break;
            const k = str();
            d[k] = read(tt);
          }
          return d;
        }
        case 11: {
          const n = dv.getInt32(pos); pos += 4;
          const a = new Int32Array(n);
          for (let i = 0; i < n; i++) { a[i] = dv.getInt32(pos); pos += 4; }
          return a;
        }
        case 12: { // long array -> 32-bit words in logical little-endian order
          const n = dv.getInt32(pos); pos += 4;
          const w = new Uint32Array(n * 2);
          for (let i = 0; i < n; i++) {
            w[2 * i + 1] = dv.getUint32(pos);
            w[2 * i] = dv.getUint32(pos + 4);
            pos += 8;
          }
          return w;
        }
        default: throw new Error('Unknown NBT tag ' + t);
      }
    }
    if (buf[0] !== 10) throw new Error('Not an NBT file.');
    pos = 1; str();
    return read(10);
  }

  // --------------------------------------------------------------- NBT write
  class Out {
    constructor() { this.b = new Uint8Array(1 << 16); this.dv = new DataView(this.b.buffer); this.n = 0; }
    need(k) {
      if (this.n + k <= this.b.length) return;
      let m = this.b.length * 2;
      while (m < this.n + k) m *= 2;
      const nb = new Uint8Array(m); nb.set(this.b);
      this.b = nb; this.dv = new DataView(nb.buffer);
    }
    u8(v) { this.need(1); this.b[this.n++] = v & 255; }
    u16(v) { this.need(2); this.dv.setUint16(this.n, v, true); this.n += 2; }
    i32(v) { this.need(4); this.dv.setInt32(this.n, v, true); this.n += 4; }
    str(s) { const e = enc.encode(s); this.u16(e.length); this.need(e.length); this.b.set(e, this.n); this.n += e.length; }
    tag(t, name) { this.u8(t); this.str(name); }
    bytes() { return this.b.slice(0, this.n); }
  }

  // ------------------------------------------- Java state -> Bedrock block
  const DIR4 = { east: 0, west: 1, south: 2, north: 3 };
  const WOODS = new Set(['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove',
    'cherry', 'bamboo', 'crimson', 'warped', 'pale_oak']);
  const NAME_MAP = {
    bricks: 'brick_block', nether_bricks: 'nether_brick', red_nether_bricks: 'red_nether_brick',
    end_stone_bricks: 'end_bricks', terracotta: 'hardened_clay', dirt_path: 'grass_path', cobweb: 'web',
    slime_block: 'slime', sugar_cane: 'reeds', lily_pad: 'waterlily', melon: 'melon_block',
    cave_air: 'air', void_air: 'air',
  };
  const SLAB_FULL = {
    quartz: 'quartz_block', purpur: 'purpur_block', brick: 'bricks', nether_brick: 'nether_bricks',
    stone_brick: 'stone_bricks', mud_brick: 'mud_bricks', end_stone_brick: 'end_stone_bricks',
    red_nether_brick: 'red_nether_bricks',
  };
  const CONN_OK = ['_fence', '_pane', '_bars'];
  const ALWAYS_SILENT = ['waterlogged', 'snowy'];
  const AIR = new Set(['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air']);

  function doubleSlabFull(base) {
    const stem = base.slice(0, -5);
    if (SLAB_FULL[stem]) return SLAB_FULL[stem];
    if (WOODS.has(stem)) return stem + '_planks';
    if (stem.endsWith('_brick')) return stem + 's';
    return stem;
  }

  function convertState(name, props, userMap, notes) {
    const i = name.lastIndexOf(':');
    const ns = i >= 0 ? name.slice(0, i) : 'minecraft';
    let base = name.slice(i + 1);
    const key = ns + ':' + base;
    const skey = key + '[' + Object.keys(props).sort().map((k) => k + '=' + props[k]).join(',') + ']';
    for (const k of [skey, key]) {
      if (userMap[k]) return [userMap[k].name, Object.assign({}, userMap[k].states || {})];
    }
    const note = (t, s) => { (notes[t] = notes[t] || new Set()).add(s); };
    let states = {};
    let handled = [];
    if (base.endsWith('_stairs')) {
      states = { weirdo_direction: DIR4[props.facing || 'east'] ?? 0, upside_down_bit: props.half === 'top' };
      handled = ['facing', 'half', 'shape'];
    } else if (base.endsWith('_slab')) {
      const t = props.type || 'bottom';
      if (t === 'double') {
        const full = doubleSlabFull(base);
        base = NAME_MAP[full] || full;
        note('double slab -> full block', key + ' -> ' + base);
      } else {
        states = { top_slot_bit: t === 'top' };
      }
      handled = ['type'];
    } else if (base.endsWith('_trapdoor')) {
      states = { direction: DIR4[props.facing || 'east'] ?? 0, open_bit: props.open === 'true', upside_down_bit: props.half === 'top' };
      handled = ['facing', 'half', 'open'];
      note('trapdoor direction (unverified)', key);
    } else if ('axis' in props) {
      states = { pillar_axis: props.axis };
      handled = ['axis'];
      if (/_(log|wood|stem|hyphae)$/.test(base)) note('log/wood naming (test in-game)', key);
    }
    base = NAME_MAP[base] || base;
    const silent = new Set(handled.concat(ALWAYS_SILENT));
    if (CONN_OK.some((s) => base.endsWith(s) || key.endsWith(s))) ['north', 'east', 'south', 'west', 'up'].forEach((k) => silent.add(k));
    const left = Object.keys(props).filter((k) => !silent.has(k)).sort();
    if (left.length) note('properties dropped', key + ': ' + left.join(','));
    return ['minecraft:' + base, states];
  }

  // ----------------------------------------------------------- litematic load
  async function load(arrayBuffer, progress) {
    progress = progress || (() => {});
    let raw = new Uint8Array(arrayBuffer);
    if (raw[0] === 0x1f && raw[1] === 0x8b) raw = await pipe(raw, new DecompressionStream('gzip'));
    const root = readNBT(raw);
    if (!root.Regions) throw new Error('This does not look like a .litematic file (no Regions).');

    const gkey = new Map();
    const gpal = [];
    const gid = (name, props) => {
      if (AIR.has(name)) return 0;
      const k = name + '|' + JSON.stringify(Object.keys(props).sort().map((p) => [p, props[p]]));
      let v = gkey.get(k);
      if (v === undefined) { gpal.push([name, props]); v = gpal.length; gkey.set(k, v); }
      return v;
    };

    const names = Object.keys(root.Regions);
    const boxes = {}; const luts = {};
    const lo = [Infinity, Infinity, Infinity]; const hi = [-Infinity, -Infinity, -Infinity];
    for (const rn of names) {
      const r = root.Regions[rn];
      const mins = []; const dims = [];
      for (const a of ['x', 'y', 'z']) {
        const p = r.Position[a]; const s = r.Size[a];
        mins.push(s < 0 ? p + s + 1 : p); dims.push(Math.abs(s));
      }
      boxes[rn] = [mins, dims];
      for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], mins[i]); hi[i] = Math.max(hi[i], mins[i] + dims[i]); }
      luts[rn] = r.BlockStatePalette.map((p) => gid(p.Name, p.Properties || {}));
    }
    const [W, H, L] = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]];
    const grid = gpal.length < 65000 ? new Uint16Array(W * H * L) : new Uint32Array(W * H * L);

    let ri = 0;
    for (const rn of names) {
      progress('Reading region ' + (++ri) + '/' + names.length + '…');
      await tick();
      const r = root.Regions[rn];
      const [[mx, my, mz], [X, Y, Z]] = boxes[rn];
      const lut = luts[rn];
      const words = r.BlockStates;
      const bits = Math.max(2, 32 - Math.clz32(lut.length - 1));
      const mask = bits >= 32 ? 0xffffffff : ((1 << bits) - 1) >>> 0;
      const ox = mx - lo[0]; const oy = my - lo[1]; const oz = mz - lo[2];
      let i = 0;
      for (let y = 0; y < Y; y++) {
        for (let z = 0; z < Z; z++) {
          for (let x = 0; x < X; x++, i++) {
            let v = 0;
            if (lut.length > 1) {
              const p = i * bits; const w = Math.floor(p / 32); const sh = p - w * 32;
              v = words[w] >>> sh;
              if (sh + bits > 32) v |= words[w + 1] << (32 - sh);
              v = (v & mask) >>> 0;
            }
            const g = lut[v];
            if (g) grid[((ox + x) * H + (oy + y)) * L + (oz + z)] = g;
          }
        }
      }
    }
    let blocks = 0;
    for (let i = 0; i < grid.length; i++) if (grid[i]) blocks++;
    return { grid, W, H, L, gpal, lo, blocks };
  }

  // -------------------------------------------------------- .mcstructure tile
  function tileBytes(m, x0, y0, z0, sx, sy, sz, bedrock, version, skipAir) {
    const { grid, H, L, gpal } = m;
    const seen = new Uint8Array(gpal.length + 1);
    let any = false;
    for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) {
      const base = ((x0 + x) * H + (y0 + y)) * L + z0;
      for (let z = 0; z < sz; z++) { const g = grid[base + z]; seen[g] = 1; if (g) any = true; }
    }
    if (!any) return null;
    const loc = new Int32Array(gpal.length + 1).fill(-1);
    const ids = [];
    for (let g = 0; g <= gpal.length; g++) {
      if (!seen[g]) continue;
      if (g === 0 && skipAir) continue;
      loc[g] = ids.length; ids.push(g);
    }
    const n = sx * sy * sz;
    const o = new Out();
    o.u8(10); o.str('');
    o.tag(3, 'format_version'); o.i32(1);
    o.tag(9, 'size'); o.u8(3); o.i32(3); o.i32(sx); o.i32(sy); o.i32(sz);
    o.tag(9, 'structure_world_origin'); o.u8(3); o.i32(3); o.i32(0); o.i32(0); o.i32(0);
    o.tag(10, 'structure');
    o.tag(9, 'block_indices'); o.u8(9); o.i32(2);
    o.u8(3); o.i32(n); o.need(n * 4);
    for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) {
      const base = ((x0 + x) * H + (y0 + y)) * L + z0;
      for (let z = 0; z < sz; z++) { o.dv.setInt32(o.n, loc[grid[base + z]], true); o.n += 4; }
    }
    o.u8(3); o.i32(n); o.need(n * 4);
    for (let i = 0; i < n; i++) { o.dv.setInt32(o.n, -1, true); o.n += 4; }
    o.tag(9, 'entities'); o.u8(10); o.i32(0);
    o.tag(10, 'palette'); o.tag(10, 'default');
    o.tag(9, 'block_palette'); o.u8(10); o.i32(ids.length);
    for (const g of ids) {
      const [name, states] = bedrock[g];
      o.tag(8, 'name'); o.str(name);
      o.tag(10, 'states');
      for (const [k, v] of Object.entries(states)) {
        if (typeof v === 'boolean') { o.tag(1, k); o.u8(v ? 1 : 0); }
        else if (typeof v === 'number') { o.tag(3, k); o.i32(v); }
        else { o.tag(8, k); o.str(String(v)); }
      }
      o.u8(0);
      o.tag(3, 'version'); o.i32(version);
      o.u8(0);
    }
    o.tag(10, 'block_position_data'); o.u8(0);
    o.u8(0); // default
    o.u8(0); // palette
    o.u8(0); // structure
    o.u8(0); // root
    return o.bytes();
  }

  // --------------------------------------------------------------------- zip
  let CRC_T = null;
  function crc32(u8) {
    if (!CRC_T) {
      CRC_T = new Uint32Array(256);
      for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC_T[n] = c >>> 0; }
    }
    let c = 0xffffffff;
    for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 255] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  async function makeZip(files, progress) {
    const parts = []; const cen = []; let offset = 0;
    const d = new Date();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    let canDeflate = typeof CompressionStream !== 'undefined';
    let k = 0;
    for (const f of files) {
      progress('Compressing ' + (++k) + '/' + files.length + '…');
      await tick();
      const nameB = enc.encode(f.path); const crc = crc32(f.data);
      let method = 0; let comp = f.data;
      if (canDeflate) {
        try { comp = await pipe(f.data, new CompressionStream('deflate-raw')); method = 8; }
        catch (e) { canDeflate = false; comp = f.data; method = 0; }
      }
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
      h.setUint16(8, method, true); h.setUint16(10, dosTime, true); h.setUint16(12, dosDate, true);
      h.setUint32(14, crc, true); h.setUint32(18, comp.length, true); h.setUint32(22, f.data.length, true);
      h.setUint16(26, nameB.length, true); h.setUint16(28, 0, true);
      parts.push(new Uint8Array(h.buffer), nameB, comp);
      cen.push({ nameB, crc, method, cs: comp.length, us: f.data.length, off: offset });
      offset += 30 + nameB.length + comp.length;
    }
    const cenStart = offset; let cenSize = 0;
    for (const c of cen) {
      const h = new DataView(new ArrayBuffer(46));
      h.setUint32(0, 0x02014b50, true); h.setUint16(4, 20, true); h.setUint16(6, 20, true); h.setUint16(8, 0x0800, true);
      h.setUint16(10, c.method, true); h.setUint16(12, dosTime, true); h.setUint16(14, dosDate, true);
      h.setUint32(16, c.crc, true); h.setUint32(20, c.cs, true); h.setUint32(24, c.us, true);
      h.setUint16(28, c.nameB.length, true); h.setUint32(42, c.off, true);
      parts.push(new Uint8Array(h.buffer), c.nameB);
      cenSize += 46 + c.nameB.length;
    }
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, cen.length, true); e.setUint16(10, cen.length, true);
    e.setUint32(12, cenSize, true); e.setUint32(16, cenStart, true);
    parts.push(new Uint8Array(e.buffer));
    return new Blob(parts, { type: 'application/octet-stream' });
  }

  // ----------------------------------------------------------------- helpers
  function uuidFor(s) {
    const seeds = [0x811c9dc5, 0x1b873593, 0xcc9e2d51, 0x85ebca6b];
    const b = [];
    for (const seed of seeds) {
      let h = seed;
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
      h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d) >>> 0; h ^= h >>> 12;
      b.push(h >>> 24, (h >>> 16) & 255, (h >>> 8) & 255, h & 255);
    }
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const x = b.map((v) => v.toString(16).padStart(2, '0')).join('');
    return [x.slice(0, 8), x.slice(8, 12), x.slice(12, 16), x.slice(16, 20), x.slice(20)].join('-');
  }

  const sanitize = (s) => (String(s || '').toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^_+|_+$/g, '') || 'build');

  // ticking-area commands, split into <=128-block squares (<=81 chunks each)
  function tickingCommands(name, W, L, origin) {
    const S = 128; const add = []; const rm = []; let i = 0;
    for (let x0 = 0; x0 < W; x0 += S) for (let z0 = 0; z0 < L; z0 += S) {
      const x1 = Math.min(x0 + S, W) - 1; const z1 = Math.min(z0 + S, L) - 1;
      const c = (v, o) => (origin ? String(o + v) : '~' + v);
      const ay = origin ? origin[1] : '~';
      const nm = name + '_' + (++i);
      add.push('tickingarea add ' + c(x0, origin && origin[0]) + ' ' + ay + ' ' + c(z0, origin && origin[2]) + ' ' +
        c(x1, origin && origin[0]) + ' ' + ay + ' ' + c(z1, origin && origin[2]) + ' ' + nm);
      rm.push('tickingarea remove ' + nm);
    }
    return { add, rm };
  }

  // ------------------------------------------------------------------- build
  async function build(model, opts, progress) {
    opts = opts || {}; progress = progress || (() => {});
    const { W, H, L, gpal } = model;
    const name = sanitize(opts.name);
    const T = Math.max(8, Math.min(64, parseInt(opts.tile, 10) || 64));
    const origin = opts.origin || null;
    const skipAir = !!opts.skipAir;
    const version = opts.blockVersion || 18153475;
    const userMap = opts.blockMap || {};

    const notes = {};
    const bedrock = [['minecraft:air', {}]];
    for (const [n, p] of gpal) bedrock.push(convertState(n, p, userMap, notes));

    const files = []; const lines = []; const cols = {};
    const nx = Math.ceil(W / T); const ny = Math.ceil(H / T); const nz = Math.ceil(L / T);
    const total = nx * ny * nz; let done = 0; let pieces = 0;
    for (let ix = 0; ix < nx; ix++) for (let iz = 0; iz < nz; iz++) for (let iy = 0; iy < ny; iy++) {
      progress('Building piece ' + (++done) + '/' + total + '…');
      if (done % 4 === 0) await tick();
      const x0 = ix * T; const y0 = iy * T; const z0 = iz * T;
      const bytes = tileBytes(model, x0, y0, z0, Math.min(T, W - x0), Math.min(T, H - y0), Math.min(T, L - z0), bedrock, version, skipAir);
      if (!bytes) continue;
      const pid = 'c_' + ix + '_' + iy + '_' + iz;
      files.push({ path: 'structures/' + name + '/' + pid + '.mcstructure', data: bytes });
      const pos = origin ? (origin[0] + x0) + ' ' + (origin[1] + y0) + ' ' + (origin[2] + z0) : '~' + x0 + ' ~' + y0 + ' ~' + z0;
      const line = 'structure load ' + name + ':' + pid + ' ' + pos;
      lines.push(line); (cols[ix + '_' + iz] = cols[ix + '_' + iz] || []).push(line);
      pieces++;
    }
    if (!pieces) throw new Error('The build is empty (only air).');
    const fn = (p, arr) => files.push({ path: 'functions/' + name + '/' + p + '.mcfunction', data: enc.encode(arr.join('\n') + '\n') });
    fn('load_all', lines);
    for (const [c, ls] of Object.entries(cols)) fn('col_' + c, ls);
    const tk = tickingCommands(name, W, L, origin);
    fn('ticking_on', tk.add); fn('ticking_off', tk.rm);
    files.push({
      path: 'manifest.json',
      data: enc.encode(JSON.stringify({
        format_version: 2,
        header: { name, description: 'lite2mc import', uuid: uuidFor('h:' + name), version: [1, 0, 0], min_engine_version: [1, 20, 0] },
        modules: [{ type: 'data', uuid: uuidFor('d:' + name), version: [1, 0, 0] }],
      }, null, 2)),
    });
    const blob = await makeZip(files, progress);
    const outNotes = {};
    for (const [t, s] of Object.entries(notes)) outNotes[t] = Array.from(s).sort();
    return { blob, name, pieces, notes: outNotes, tickingAreas: tk.add.length, files, size: blob.size };
  }

  return { load, build, sanitize, convertState, readNBT };
});
