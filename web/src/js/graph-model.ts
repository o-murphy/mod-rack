// The link graph, from the connections MOD announces (connect / disconnect): node ids, the layered "snake" layout and the
// shared line-end allocation. Pure functions: no DOM; state comes in as `st` ({ hw, slots, meta, edges }).

// port path ("inst/sym" or a hardware port) -> "audio" | "midi" | "cv"
export function portKind(st, path) {
  const hw = st.hw.get(path); if (hw) return hw.kind;
  const [inst, sym] = path.split("/"), sl = st.slots.get(inst), ports = sl && (st.meta.get(sl.uri) || {}).ports;
  if (!ports) return "audio";
  for (const k of ["audio", "midi", "cv"]) for (const d of ["input", "output"]) if (((ports[k] || {})[d] || []).some((q) => q.symbol === sym)) return k;
  return "audio";
}

// node id of a port: the plugin instance, or a hardware terminal per signal kind (IN/OUT audio, MIDI IN/OUT, CV IN/OUT)
export const IO_NAMES = new Set(["IN", "OUT", "MIDI IN", "MIDI OUT", "CV IN", "CV OUT"]);
export const ioLabel = (id) => (id === "IN" ? "AUDIO IN" : id === "OUT" ? "AUDIO OUT" : id);       // the audio terminals are named like the MIDI / CV ones
export const kindOfIO = (id) => id.startsWith("MIDI") ? "midi" : id.startsWith("CV") ? "cv" : "audio";

export function nodeOf(st, path) {
  const hw = st.hw.get(path);
  if (hw) return (hw.kind === "midi" ? "MIDI " : hw.kind === "cv" ? "CV " : "") + (hw.dir === 0 ? "IN" : "OUT");
  return path.split("/")[0];
}

export const RAIL_COL = { audio: "#b388ff", midi: "#4fc3f7", cv: "#ffd54f" };
export const RAIL_LANE = 9;
export const RAIL_HUES = { audio: [262, 292, 236, 276, 248], midi: [200, 182, 216, 190, 208], cv: [48, 36, 58, 42, 30] };   // every stereo pair gets its own shade of its kind colour

// per link (node>node>kind): the source / destination PORTS it joins, so lines that share a port can share one end
export function linkPorts(st) {
  const ports = new Map();
  for (const e of st.edges) {
    const [sp, dp] = e.split(" "), kind = portKind(st, sp), pk = nodeOf(st, sp) + ">" + nodeOf(st, dp) + ">" + kind;
    if (kind !== portKind(st, dp)) continue;
    const q = ports.get(pk) || ports.set(pk, { src: new Set(), dst: new Set() }).get(pk); q.src.add(sp); q.dst.add(dp);
  }
  return ports;
}

// the real graph, from the connections MOD announces (connect / disconnect), not from the rack order
export function buildGraph(st, labels) {
  const succ = new Map(), mixed = new Set(), spread = new Set(), srcCount = new Map(), fan = new Map(), pairs = new Map(), kinds = new Map();
  for (const e of st.edges) {
    const [s, d] = e.split(" ");
    const kind = portKind(st, s);
    if (kind !== portKind(st, d)) continue;                                           // only like-with-like links
    const a = nodeOf(st, s), b = nodeOf(st, d);
    if (a === b) continue;
    const pk = a + ">" + b + ">" + kind;
    pairs.set(pk, (pairs.get(pk) || 0) + 1);                                      // port-level links between this pair (2 = stereo)
    kinds.set(pk, { a, b, kind });
    const fk = s + ">" + b; (fan.get(fk) || fan.set(fk, new Set()).get(fk)).add(d);   // one output port feeding several ports of one node
    if (!succ.has(a)) succ.set(a, new Set());
    succ.get(a).add(b);
    srcCount.set(d, (srcCount.get(d) || 0) + 1);
  }
  for (const [d, n] of srcCount) if (n > 1) mixed.add(nodeOf(st, d));                 // several sources into one port (a mix / sum)
  for (const [k, ports] of fan) if (ports.size > 1) spread.add(k.split(">").pop());   // one signal split over several inputs
  const nodes = new Set<string>(); for (const { a, b } of kinds.values()) { nodes.add(a); nodes.add(b); }
  const hasPred = new Set([...succ.values()].flatMap((s) => [...s]));
  const level = new Map<string, number>([...nodes].filter((n) => !hasPred.has(n)).map((n) => [n, 0] as [string, number]));    // sources (the IN terminals) start at level 0
  for (let pass = 0; pass < 64; pass++) {                                         // longest path; the pass cap guards against loops
    let ch = false;
    for (const [a, set] of succ) if (level.has(a)) for (const b of set) if (!(level.get(b) >= level.get(a) + 1)) { level.set(b, level.get(a) + 1); ch = true; }
    if (!ch) break;
  }
  for (const n of nodes) if (!level.has(n)) level.set(n, 0);
  if (level.has("OUT")) level.set("OUT", Math.max(...level.values()));            // the audio output is the last row
  const sinks = new Set([...level.keys()].filter((n) => !IO_NAMES.has(n) && !(succ.get(n) && succ.get(n).size)));   // a tap: signal does not continue
  const loose = labels.filter((l) => !level.has(l));
  const edges = [...kinds.values()].filter(({ a, b }) => level.get(b) > level.get(a)).map(({ a, b, kind }) => [a, b, kind]);
  return { level, edges, mixed, spread, pairs, sinks, loose, any: kinds.size > 0 };
}


// Layered layout in the spirit of the contract graph editor (level = longest path; a long link gets a "dummy" in each
// level it crosses so nodes make room; order inside a level by barycentres), laid out as a SNAKE: levels run left->right,
// then right->left on the next row, and so on. Links turn at the row ends with a rounded U-turn.
export function layoutGraph(g, boxW, { st, labels, gthumbs, aspectOf }) {
  const levels = [], item = new Map(), rank = new Map(labels.map((l, i) => [l, i]));
  const add = (key, lv, node) => { const it = { key, lv, node, up: [], down: [] }; item.set(key, it); (levels[lv] ||= []).push(it); return it; };
  for (const [id, l] of g.level) add(id, l, id);
  const links = [];
  for (const [a, b, kind] of g.edges) {
    let prev = item.get(a); const chain = [prev];
    for (let l = g.level.get(a) + 1; l < g.level.get(b); l++) { const d = add(a + ">" + b + "@" + l, l, null); prev.down.push(d); d.up.push(prev); chain.push(d); prev = d; }
    const to = item.get(b); prev.down.push(to); to.up.push(prev); chain.push(to);
    links.push({ chain, a, b, kind });
  }
  levels.forEach((r) => r.sort((x, y) => (Number(rank.get(x.node) ?? 1e6)) - (Number(rank.get(y.node) ?? 1e6))));
  const index = () => levels.forEach((r) => r.forEach((it, i) => { it.pos = i; }));
  const bary = (it, side) => it[side].length ? it[side].reduce((s, o) => s + o.pos, 0) / it[side].length : it.pos;
  index();
  for (let sweep = 0; sweep < 8; sweep++) {
    const down = sweep % 2 === 0;
    (down ? levels.slice(1) : levels.slice(0, -1).reverse()).forEach((r) => { r.sort((x, y) => bary(x, down ? "up" : "down") - bary(y, down ? "up" : "down")); index(); });
  }
  const NW = gthumbs ? 92 : 104, NH = gthumbs ? 58 : 38, IO = NH, DH = 12, GAP = 30, VG = 8, ROWG = 14, MARGIN = 30;
  const ioW = (id) => Math.max(IO, ioLabel(id).length * 6.6 + 16);
  // with thumbnails a node is as wide as its picture (so the wires touch the picture, not an invisible box)
  const thumbW = (id) => { const a = aspectOf(id) || 1.5; return Math.min(NW, Math.round((NH - 6) * a) + 6); };
  const wOf = (it) => !it.node ? 10 : IO_NAMES.has(it.node) ? ioW(it.node) : gthumbs && st.slots.has(it.node) ? thumbW(it.node) : NW;
  const hOf = (it) => !it.node ? DH : IO_NAMES.has(it.node) ? IO : NH;
  const usable = Math.max(NW, boxW) - 2 * MARGIN;
  const per = Math.max(1, Math.floor((usable + GAP) / (NW + GAP)));
  const W = 2 * MARGIN + per * NW + (per - 1) * GAP;
  const nRows = Math.ceil(levels.length / per), rowH = [], rowY = [];
  for (let r = 0; r < nRows; r++) rowH[r] = Math.max(...levels.slice(r * per, r * per + per).map((lv) => lv.reduce((s, it) => s + hOf(it), 0) + (lv.length - 1) * VG));
  let y = 8; for (let r = 0; r < nRows; r++) { rowY[r] = y; y += rowH[r] + ROWG; }       // rowY = the row's top grid line
  levels.forEach((lv, li) => {
    const r = Math.floor(li / per), j = li % per, rev = r % 2 === 1;
    const cx = rev ? W - MARGIN - NW / 2 - j * (NW + GAP) : MARGIN + NW / 2 + j * (NW + GAP);
    let yy = rowY[r];                                                           // every level starts on the row's top line: one grid
    lv.forEach((it) => { it.x = cx; it.y = yy + hOf(it) / 2; it.row = r; it.rev = rev; yy += hOf(it) + VG; });
  });
  return { levels, links, W, H: y - ROWG + 8, NW, NH, wOf, hOf, per, ioW, IO };
}

export const wrap2 = (s, n = 15) => {                                                   // up to two lines
  if (s.length <= n) return [s];
  const w = s.split(/\s+/); let a = "", i = 0;
  while (i < w.length && (a + " " + w[i]).trim().length <= n) a = (a + " " + w[i++]).trim();
  const rest = w.slice(i).join(" ");
  return [a || s.slice(0, n), rest.length > n ? rest.slice(0, n - 1) + "…" : rest].filter(Boolean);
};


// Every line has its own end on each node; lines that leave from / arrive at the very same port(s) share ONE end (a fork or a
// sum point). The ends of one node are spread around its anchor, inputs and outputs separately.
// links: [{ a, b, kind }], ports: linkPorts(st). -> { slot(l, side), count(side, id) }  (side "o" = source end, "i" = destination end)
export function makeEnds(links, ports) {
  const slots = new Map(), cnt = new Map();
  const key = (l, side) => { const q = ports.get(l.a + ">" + l.b + ">" + l.kind); return side + "|" + (side === "o" ? l.a : l.b) + "|" + (q ? [...(side === "o" ? q.src : q.dst)].sort().join(",") : l.a + l.b); };
  for (const l of links) for (const side of ["o", "i"]) {
    const k = key(l, side), g2 = side + (side === "o" ? l.a : l.b);
    if (!slots.has(k)) { slots.set(k, cnt.get(g2) || 0); cnt.set(g2, (cnt.get(g2) || 0) + 1); }
  }
  return { slot: (l, side) => slots.get(key(l, side)), count: (side, id) => cnt.get(side + id) };
}
