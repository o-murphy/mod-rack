import { fmtUnit, parseTyped } from "./units.js";

/*
 * Mirror of the MOD protocol subset used by src/mod_rack/mod_client.py.
 * Names follow mod_client.py where possible:
 *   WsProtocol.parse   -> parseWs()
 *   effect_get         -> effectGet()
 *   effect_image       -> effectImageUrl()
 *   effect_add         -> effectAdd()
 *   effect_remove      -> effectRemove()
 *   effect_param_set   -> effectParamSet()
 *   effect_bypass      -> effectBypass()
 *   plugin_pos         -> effectPosition()
 * WS: text commands on ws://<host>:18181/websocket. REST: http://<host>:18181.
 */
(() => {
  const $ = (id) => document.getElementById(id);
  const PORT = 18181;
  const GRAPH_PREFIX = "/graph/";
  const SEND_THROTTLE_MS = 40;
  const ATOM_PATH = "http://lv2plug.in/ns/ext/atom#Path";

  // per-plugin (by URI) view preferences survive reloads
  function prefLoad(key, dflt) {
    try { const v = JSON.parse(localStorage.getItem("modrack." + key)); return Array.isArray(v) ? v : dflt; }
    catch (e) { return dflt; }
  }
  function prefSave(key, val) { try { localStorage.setItem("modrack." + key, JSON.stringify(val)); } catch (e) {} }

  const st = {
    base: "", wsUrl: "", ws: null,
    slots: new Map(),   // label -> slot
    meta: new Map(),    // uri -> effect JSON from /effect/get
    colors: new Map(),  // uri -> CSS background tinted from the thumbnail
    catalog: null,      // /effect/list, loaded on first open of the picker
    open: new Set(),    // labels of expanded slots
    saved: prefLoad("open", []),   // remembered expanded slot ids, used only while auto-collapse is off (they survive reloads and pedalboard loads; ids of other pedalboards stay)
    // how a plugin opens: "accordion" (opening one collapses the others, default), "multi" (any number open) or "popup" (a full-screen dialog)
    mode: (() => { const m = prefLoad("mode", [null])[0]; return ["accordion", "multi", "popup"].includes(m) ? m : (prefLoad("accordion", [true])[0] === false ? "multi" : "accordion"); })(),
    get accordion() { return this.mode === "accordion"; },
    get popups() { return this.mode === "popup"; },
    popup: null,
    dragging: null,
    allParams: new Set(prefLoad("allParams", [])), // plugin uris whose standard view shows every parameter (not only the MOD panel ones)
    hw: new Map(),      // hardware ports: path -> { kind: "audio"|"midi", dir: 0|1 }
    edges: new Set(),   // "src dst" port paths, exactly as MOD announces them (connect / disconnect)
    allowed: null,      // Set of plugin URIs the router whitelist accepts; null = router unknown (nothing greyed out)
    skin: new Map(prefLoad("skin", [])),   // plugin uri -> "mod" | "generic"; unset = the standard view
    skinH: new Map(prefLoad("skinH", [])),   // plugin uri -> last fitted panel height (initial size while loading)
    renderQueued: false,
  };

  const $log = $("log");
  function log(msg) {
    $log.textContent = `${new Date().toLocaleTimeString()}  ${msg}\n` + $log.textContent;
    $log.textContent = $log.textContent.slice(0, 20000);
  }
  const setLog = (open) => { document.body.classList.toggle("log-open", open); if (open) setGraph(false); };
  // ---------- graph: the chain as a snake (left->right, then right->left, ...) ----------
  const setGraph = (open) => { document.body.classList.toggle("graph-open", open); if (open) { document.body.classList.remove("log-open"); refreshGraph(); } };
  // port path ("inst/sym" or a hardware port) -> "audio" | "midi" | "cv"
  function portKind(path) {
    const hw = st.hw.get(path); if (hw) return hw.kind;
    const [inst, sym] = path.split("/"), sl = st.slots.get(inst), ports = sl && (st.meta.get(sl.uri) || {}).ports;
    if (!ports) return "audio";
    for (const k of ["audio", "midi", "cv"]) for (const d of ["input", "output"]) if (((ports[k] || {})[d] || []).some((q) => q.symbol === sym)) return k;
    return "audio";
  }
  // node id of a port: the plugin instance, or a hardware terminal per signal kind (IN/OUT audio, MIDI IN/OUT, CV IN/OUT)
  const IO_NAMES = new Set(["IN", "OUT", "MIDI IN", "MIDI OUT", "CV IN", "CV OUT"]);
  const ioLabel = (id) => (id === "IN" ? "AUDIO IN" : id === "OUT" ? "AUDIO OUT" : id);       // the audio terminals are named like the MIDI / CV ones
  const kindOfIO = (id) => id.startsWith("MIDI") ? "midi" : id.startsWith("CV") ? "cv" : "audio";
  function nodeOf(path) {
    const hw = st.hw.get(path);
    if (hw) return (hw.kind === "midi" ? "MIDI " : hw.kind === "cv" ? "CV " : "") + (hw.dir === 0 ? "IN" : "OUT");
    return path.split("/")[0];
  }
  // the real graph, from the connections MOD announces (connect / disconnect), not from the rack order
  function buildGraph() {
    const succ = new Map(), mixed = new Set(), spread = new Set(), srcCount = new Map(), fan = new Map(), pairs = new Map(), kinds = new Map();
    for (const e of st.edges) {
      const [s, d] = e.split(" ");
      const kind = portKind(s);
      if (kind !== portKind(d)) continue;                                           // only like-with-like links
      const a = nodeOf(s), b = nodeOf(d);
      if (a === b) continue;
      const pk = a + ">" + b + ">" + kind;
      pairs.set(pk, (pairs.get(pk) || 0) + 1);                                      // port-level links between this pair (2 = stereo)
      kinds.set(pk, { a, b, kind });
      const fk = s + ">" + b; (fan.get(fk) || fan.set(fk, new Set()).get(fk)).add(d);   // one output port feeding several ports of one node
      if (!succ.has(a)) succ.set(a, new Set());
      succ.get(a).add(b);
      srcCount.set(d, (srcCount.get(d) || 0) + 1);
    }
    for (const [d, n] of srcCount) if (n > 1) mixed.add(nodeOf(d));                 // several sources into one port (a mix / sum)
    for (const [k, ports] of fan) if (ports.size > 1) spread.add(k.split(">").pop());   // one signal split over several inputs
    const nodes = new Set(); for (const { a, b } of kinds.values()) { nodes.add(a); nodes.add(b); }
    const hasPred = new Set([...succ.values()].flatMap((s) => [...s]));
    const level = new Map([...nodes].filter((n) => !hasPred.has(n)).map((n) => [n, 0]));    // sources (the IN terminals) start at level 0
    for (let pass = 0; pass < 64; pass++) {                                         // longest path; the pass cap guards against loops
      let ch = false;
      for (const [a, set] of succ) if (level.has(a)) for (const b of set) if (!(level.get(b) >= level.get(a) + 1)) { level.set(b, level.get(a) + 1); ch = true; }
      if (!ch) break;
    }
    for (const n of nodes) if (!level.has(n)) level.set(n, 0);
    if (level.has("OUT")) level.set("OUT", Math.max(...level.values()));            // the audio output is the last row
    const sinks = new Set([...level.keys()].filter((n) => !IO_NAMES.has(n) && !(succ.get(n) && succ.get(n).size)));   // a tap: signal does not continue
    const loose = orderedSlots().map((s) => s.label).filter((l) => !level.has(l));
    const edges = [...kinds.values()].filter(({ a, b }) => level.get(b) > level.get(a)).map(({ a, b, kind }) => [a, b, kind]);
    return { level, edges, mixed, spread, pairs, sinks, loose, any: kinds.size > 0 };
  }

  // Layered layout in the spirit of the contract graph editor (level = longest path; a long link gets a "dummy" in each
  // level it crosses so nodes make room; order inside a level by barycentres), laid out as a SNAKE: levels run left->right,
  // then right->left on the next row, and so on. Links turn at the row ends with a rounded U-turn.
  function layoutGraph(g, boxW) {
    const levels = [], item = new Map(), rank = new Map(orderedSlots().map((s, i) => [s.label, i]));
    const add = (key, lv, node) => { const it = { key, lv, node, up: [], down: [] }; item.set(key, it); (levels[lv] ||= []).push(it); return it; };
    for (const [id, l] of g.level) add(id, l, id);
    const links = [];
    for (const [a, b, kind] of g.edges) {
      let prev = item.get(a); const chain = [prev];
      for (let l = g.level.get(a) + 1; l < g.level.get(b); l++) { const d = add(a + ">" + b + "@" + l, l, null); prev.down.push(d); d.up.push(prev); chain.push(d); prev = d; }
      const to = item.get(b); prev.down.push(to); to.up.push(prev); chain.push(to);
      links.push({ chain, a, b, kind });
    }
    levels.forEach((r) => r.sort((x, y) => (rank.get(x.node) ?? 1e6) - (rank.get(y.node) ?? 1e6)));
    const index = () => levels.forEach((r) => r.forEach((it, i) => { it.pos = i; }));
    const bary = (it, side) => it[side].length ? it[side].reduce((s, o) => s + o.pos, 0) / it[side].length : it.pos;
    index();
    for (let sweep = 0; sweep < 8; sweep++) {
      const down = sweep % 2 === 0;
      (down ? levels.slice(1) : levels.slice(0, -1).reverse()).forEach((r) => { r.sort((x, y) => bary(x, down ? "up" : "down") - bary(y, down ? "up" : "down")); index(); });
    }
    const NW = GTHUMBS ? 92 : 104, NH = GTHUMBS ? 58 : 38, IO = NH, DH = 12, GAP = 30, VG = 8, ROWG = 14, MARGIN = 30;
    const ioW = (id) => Math.max(IO, ioLabel(id).length * 6.6 + 16);
    // with thumbnails a node is as wide as its picture (so the wires touch the picture, not an invisible box)
    const thumbW = (id) => { const c = cards.get(id), a = c && c.img && c.img.naturalWidth ? c.img.naturalWidth / c.img.naturalHeight : 1.5; return Math.min(NW, Math.round((NH - 6) * a) + 6); };
    const wOf = (it) => !it.node ? 10 : IO_NAMES.has(it.node) ? ioW(it.node) : GTHUMBS && st.slots.has(it.node) ? thumbW(it.node) : NW;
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
  const GTHUMBS = new URLSearchParams(location.search).get("gthumbs") !== "0";   // TEMP experiment: plugin thumbnails instead of name blocks in the graph (?gthumbs=0 = off)
  const SVGNS = "http://www.w3.org/2000/svg";
  const sv = (tag, attrs = {}, kids = []) => { const e = document.createElementNS(SVGNS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); kids.forEach((c) => c && e.appendChild(c)); return e; };
  const wrap2 = (s, n = 15) => {                                                   // up to two lines
    if (s.length <= n) return [s];
    const w = s.split(/\s+/); let a = "", i = 0;
    while (i < w.length && (a + " " + w[i]).trim().length <= n) a = (a + " " + w[i++]).trim();
    const rest = w.slice(i).join(" ");
    return [a || s.slice(0, n), rest.length > n ? rest.slice(0, n - 1) + "…" : rest].filter(Boolean);
  };

  // ---------- rail: the links between plugins, drawn in a gutter left of the rack cards (from the same MOD connect events) ----------
  const RAIL_COL = { audio: "#b388ff", midi: "#4fc3f7", cv: "#ffd54f" }, LANE = 9;
  const RAIL_HUES = { audio: [262, 292, 236, 276, 248], midi: [200, 182, 216, 190, 208], cv: [48, 36, 58, 42, 30] };   // every stereo pair gets its own shade of its kind colour
  let railQ = 0;
  const scheduleRail = () => { if (!railQ) railQ = requestAnimationFrame(() => { railQ = 0; refreshRail(); }); };
  const railRO = new ResizeObserver(scheduleRail);
  // per link (node>node>kind): the source / destination PORTS it joins, so lines that share a port can share one end
  function linkPorts() {
    const ports = new Map();
    for (const e of st.edges) {
      const [sp, dp] = e.split(" "), kind = portKind(sp), pk = nodeOf(sp) + ">" + nodeOf(dp) + ">" + kind;
      if (kind !== portKind(dp)) continue;
      const q = ports.get(pk) || ports.set(pk, { src: new Set(), dst: new Set() }).get(pk); q.src.add(sp); q.dst.add(dp);
    }
    return ports;
  }
  function refreshRail() {
    const chain = $("chain"), wrap = $("chainwrap");
    let svg = $("rail"); if (!svg) { svg = sv("svg", { id: "rail" }); wrap.appendChild(svg); }
    const g = buildGraph(), ys = new Map();
    for (const [label, c] of cards) if (c.el.parentNode === chain) { const h = c.el.querySelector(".head"); ys.set(label, c.el.offsetTop + (h ? h.offsetHeight / 2 : 20)); }
    const edges = g.edges.filter(([a, b]) => (ys.has(a) || IO_NAMES.has(a)) && (ys.has(b) || IO_NAMES.has(b)));
    // the gutter for the lines is made with a margin on the slots that have signal ports; the ones without (Notes) keep the full width
    const setPad = (r, t, b) => {
      chain.style.paddingTop = t; chain.style.paddingBottom = b;
      const gap = r ? parseFloat(r) - 10 : 0;
      for (const c of cards.values()) c.el.style.marginRight = gap > 0 && hasSignalPorts(c.slot) ? gap + "px" : "";
    };
    if (st.popup) { svg.style.display = "none"; return; }                                  // the dialog covers the rack
    if (!st.rail || !edges.length) { svg.replaceChildren(); svg.style.display = "none"; setPad("", "", ""); return; }
    svg.style.display = "";
    const tops = [], bots = [];                                                    // hardware terminals: inputs above the cards, outputs below
    for (const [a, b] of edges) { if (IO_NAMES.has(a) && !tops.includes(a)) tops.push(a); if (IO_NAMES.has(b) && !bots.includes(b)) bots.push(b); }
    const T = 10 + 13 * tops.length, B = 10 + 13 * bots.length;
    const P0t = parseFloat(chain.style.paddingTop) || 10, P0b = parseFloat(chain.style.paddingBottom) || 10;
    const H0 = wrap.offsetHeight - P0t - P0b + T + B;                              // height with the new paddings
    // the output terminals sit right under the last slot with signal ports (above the "No signal ports" group, if there is one)
    let sigBottom = 0, extras = false;
    for (const [label, c] of cards) if (c.el.parentNode === chain) { if (hasSignalPorts(c.slot)) sigBottom = Math.max(sigBottom, c.el.offsetTop + c.el.offsetHeight); else extras = true; }
    const botY = (i) => extras ? sigBottom + 10 + 13 * i + (T - P0t) : H0 - 8 - 13 * i;
    const baseY = (id) => IO_NAMES.has(id) ? (tops.includes(id) ? 8 + 13 * tops.indexOf(id) : botY(bots.indexOf(id))) : ys.get(id) + (T - P0t);
    // every line (a stereo pair = two lines) has its own end on each node: ends of one node are spread around its anchor
    const lines = [];
    for (const [a, b, kind] of edges) lines.push({ a, b, kind, dbl: (g.pairs.get(a + ">" + b + ">" + kind) || 1) > 1 });   // a stereo pair stays ONE unit: two tight lines on a shared translucent band
    const pc = {}; for (const l of lines) if (l.dbl) l.shade = pc[l.kind] = (pc[l.kind] ?? -1) + 1;   // the n-th pair of a kind
    const STEP = 13, PO = 3, XO = 0, HG = 9;                                        // end spacing so the dots never overlap; HG = half gap between a node's input group (above) and output group (below)
    // inputs and outputs of a node are spread separately, each group around the same anchor, so one in + one out sit on the same level;
    // lines that leave from / arrive at the very same port(s) share ONE end (a fork or a sum point) instead of getting separate ones
    const ports = linkPorts();
    const slots = new Map(), cnt = new Map();
    const endKey = (l, side) => { const q = ports.get(l.a + ">" + l.b + ">" + l.kind); return side + "|" + (side === "o" ? l.a : l.b) + "|" + (q ? [...(side === "o" ? q.src : q.dst)].sort().join(",") : l.a + l.b); };
    for (const l of lines) for (const side of ["o", "i"]) {
      const k = endKey(l, side), g2 = side + (side === "o" ? l.a : l.b);
      if (!slots.has(k)) { slots.set(k, cnt.get(g2) || 0); cnt.set(g2, (cnt.get(g2) || 0) + 1); }
    }
    const endY = (l, side) => {                                                     // inputs sit ABOVE the anchor, outputs BELOW it (when a node has both)
      const id = side === "o" ? l.a : l.b, k = slots.get(endKey(l, side)), n = cnt.get(side + id), both = cnt.get((side === "o" ? "i" : "o") + id);
      if (!both) return baseY(id) + (k - (n - 1) / 2) * STEP;
      return side === "i" ? baseY(id) - HG - (n - 1 - k) * STEP : baseY(id) + HG + k * STEP;
    };
    for (const l of lines) { l.ya = endY(l, "o"); l.yb = endY(l, "i"); l.lo = Math.min(l.ya, l.yb); l.hi = Math.max(l.ya, l.yb); }
    // lanes by interval colouring: lines whose spans overlap go to different lanes
    const ends = []; lines.sort((p, q) => p.lo - q.lo || (p.hi - p.lo) - (q.hi - q.lo));
    for (const l of lines) { let k = ends.findIndex((x) => x <= l.lo - 3); if (k < 0) k = ends.length; ends[k] = l.hi; l.lane = k; }
    const RW = 12 + XO + LANE * ends.length, dotX = 3;                                  // the rail sits to the RIGHT of the cards: x grows away from them
    setPad(RW + 6 + "px", T + "px", B + "px");
    const out = [];
    for (const l of lines) {
      const lx = 8 + XO + l.lane * LANE, sy = l.yb >= l.ya ? 1 : -1, R = Math.min(6, Math.abs(l.yb - l.ya) / 2), col = RAIL_COL[l.kind];
      const path = (o) => `M${dotX + XO},${l.ya + o} H${lx + o - R} Q${lx + o},${l.ya + o} ${lx + o},${l.ya + o + sy * R} V${l.yb + o - sy * R} Q${lx + o},${l.yb + o} ${lx + o - R},${l.yb + o} H${dotX}`;
      for (const o of l.dbl ? [-PO, PO] : [0]) {
        const col = l.dbl ? `hsl(${RAIL_HUES[l.kind][l.shade % 5]} 100% ${l.shade % 2 ? 62 : 74}%)` : RAIL_COL[l.kind];
        out.push(sv("path", { d: path(o), fill: "none", stroke: col, "stroke-width": 1.8 }));
        out.push(sv("path", { d: l.dbl ? "M-2.5,-3 L2.5,-3 L0,3 z" : "M-4,-4 L4,-4 L0,5 z", fill: col, transform: `translate(${lx + o},${(l.ya + l.yb) / 2 + o}) rotate(${sy > 0 ? 0 : 180})` }));
        out.push(sv("circle", { cx: dotX + XO, cy: l.ya + o, r: 2.3, fill: col }), sv("circle", { cx: dotX, cy: l.yb + o, r: 2.3, fill: col }));
      }
    }
    for (const id of [...tops, ...bots]) { const t = sv("text", { x: dotX - 6, y: baseY(id) + 3, fill: RAIL_COL[kindOfIO(id)], "text-anchor": "end" }); t.textContent = ioLabel(id); out.push(t); }
    svg.setAttribute("width", RW + 6); svg.setAttribute("height", H0);
    svg.replaceChildren(...out);
  }
  function refreshGraph() {
    scheduleRail();
    if (!document.body.classList.contains("graph-open")) return;
    const box = $("graph"), g = buildGraph();
    box.innerHTML = "";
    if (!g.any) { box.innerHTML = '<div class="empty">No connections (MOD has not reported the graph yet)</div>'; return; }
    const L = layoutGraph(g, Math.min(box.clientWidth - 24 || 360, 420)), { NW, NH } = L;
    const turns = new Map();                                                       // lanes for the U-turns between two rows
    const R = 8;                                                                    // corner radius
    const arrowPaths = [];
    // line ends like in the rack rail: every end has its own place on the node's side; lines of the same port(s) share one end
    const pp = linkPorts(), gslots = new Map(), gcnt = new Map(), GST = 13, PO = 3;
    const gkey = (lk, side) => { const q = pp.get(lk.a + ">" + lk.b + ">" + lk.kind); return side + "|" + (side === "o" ? lk.a : lk.b) + "|" + (q ? [...(side === "o" ? q.src : q.dst)].sort().join(",") : lk.a + lk.b); };
    for (const lk of L.links) for (const side of ["o", "i"]) { const k = gkey(lk, side), g2 = side + (side === "o" ? lk.a : lk.b); if (!gslots.has(k)) { gslots.set(k, gcnt.get(g2) || 0); gcnt.set(g2, (gcnt.get(g2) || 0) + 1); } }
    const gOff = (lk, side) => (gslots.get(gkey(lk, side)) - (gcnt.get(side + (side === "o" ? lk.a : lk.b)) - 1) / 2) * GST;   // each side of a node: its ends spread around the middle
    const pc = {};
    const edges = L.links.map((lk) => {
      const { chain, a, b, kind } = lk, dbl = (g.pairs.get(a + ">" + b + ">" + kind) || 0) > 1, eoA = gOff(lk, "o"), eoB = gOff(lk, "i"), lanes = [];
      if (dbl) lk.shade = pc[kind] = (pc[kind] ?? -1) + 1;                         // the n-th stereo pair of this kind: its own shade
      const route = (o) => {                                                       // o = offset of this line inside a stereo pair
        let d = "", sx, sy0, ex, ey;
        for (let i = 0; i < chain.length - 1; i++) {
          const p = chain[i], q = chain[i + 1], dir = p.rev ? -1 : 1, last = i === chain.length - 2;
          const px = p.x + dir * L.wOf(p) / 2, py = p.y + o + (i === 0 ? eoA : 0), qy = q.y + o + (last ? eoB : 0);
          if (i === 0) { sx = px; sy0 = py; }
          if (p.row === q.row) {                                                    // same row: straight, or a stepped line
            const qx = q.x - dir * L.wOf(q) / 2, tail = q.node ? 1 : 0, dy = qy - py, sy = Math.sign(dy);
            if (last) { ex = qx; ey = qy; }
            if (Math.abs(dy) < 1) d += (i ? "" : `M${px},${py}`) + ` H${qx - dir * tail}`;
            else if (Math.abs(dy) < 2 * R) { const k = Math.max(12, Math.abs(qx - px) / 2) * dir; d += (i ? "" : `M${px},${py}`) + ` C${px + k},${py} ${qx - k},${qy} ${qx - dir * tail},${qy}`; }
            else { const mx = px + dir * Math.min(14, Math.abs(qx - px) / 2) + o; d +=       // branch off close to the source, so it reads as a fork of that wire
             (i ? "" : `M${px},${py}`) + ` H${mx - dir * R} Q${mx},${py} ${mx},${py + sy * R} V${qy - sy * R} Q${mx},${qy} ${mx + dir * R},${qy} H${qx - dir * tail}`; }
          } else {                                                                  // next row: round the corner at the end of the row
            if (lanes[i] === undefined) { const key = p.row, ln = turns.get(key) || 0; turns.set(key, ln + 1); lanes[i] = ln; }
            const lx = (dir > 0 ? L.W - 26 + 6 * lanes[i] + 4 : 26 - 6 * lanes[i] - 4) + o;
            const qx = q.x + dir * L.wOf(q) / 2, s = dir;
            if (last) { ex = qx; ey = qy; }
            d += (i ? "" : `M${px},${py}`) + ` H${lx - s * R} Q${lx},${py} ${lx},${py + R} V${qy - R} Q${lx},${qy} ${lx - s * R},${qy} H${qx + s}`;
          }
        }
        return { d, sx, sy: sy0, ex, ey };
      };
      const tap = g.sinks.has(b) ? " tap" : "";
      const parts = [];
      for (const o of dbl ? [-PO, PO] : [0]) {
        const r = route(o), col = dbl ? `hsl(${RAIL_HUES[kind][lk.shade % 5]} 100% ${lk.shade % 2 ? 62 : 74}%)` : null;
        const path = sv("path", dbl ? { class: "edge" + tap, style: `stroke:${col}`, d: r.d } : { class: "edge k-" + kind + tap, d: r.d });
        parts.push(path, sv("circle", { cx: r.sx, cy: r.sy, r: 2.4, class: "gdot k-" + kind, ...(col ? { style: `fill:${col}` } : {}) }), sv("circle", { cx: r.ex, cy: r.ey, r: 2.4, class: "gdot k-" + kind, ...(col ? { style: `fill:${col}` } : {}) }));
        arrowPaths.push([path, kind, dbl, col]);
      }
      return sv("g", {}, parts);
    });
    const nodes = [];
    for (const r of L.levels) for (const it of r) {
      if (!it.node) continue;
      const id = it.node, slot = st.slots.get(id), io = IO_NAMES.has(id), nw = L.wOf(it);
      const cls = "node" + (io ? " io k-" + kindOfIO(id) : "") + (slot && slot.bypassed ? " byp" : "") + (g.sinks.has(id) ? " sink" : "") + (GTHUMBS && slot && !io ? " bare" : "");
      const n = sv("g", { class: cls, transform: `translate(${it.x},${it.y})` });
      if (io) {
        const w = L.ioW(id);
        n.appendChild(sv("rect", { x: -w / 2, y: -19, width: w, height: 38, rx: 19 })); const tx = sv("text", { y: 4 }); tx.textContent = ioLabel(id); n.appendChild(tx);
        if (g.spread.has(id)) { const m = sv("text", { class: "spr", x: w / 2 - 12, y: -12 }); m.textContent = "⇉"; n.appendChild(m); }
        n.appendChild(sv("title")).textContent = ioLabel(id) + (g.spread.has(id) ? " — one signal split over several ports" : "");
      }
      else {
        const tint = slot && st.colors.get(slot.uri);
        const c0 = cards.get(id), asp = c0 && c0.img && c0.img.naturalWidth ? c0.img.naturalWidth / c0.img.naturalHeight : 1.5;
        const bh = GTHUMBS && slot ? Math.min(NH, (nw - 6) / asp + 6) : NH;           // the frame follows the picture's real height (wide pedals are shorter than the node box)
        n.appendChild(sv("rect", { x: -nw / 2, y: -bh / 2, width: nw, height: bh, rx: 10, ...(tint && !GTHUMBS ? { style: `fill:${tint}` } : {}) }));
        if (GTHUMBS && slot) n.appendChild(sv("image", { href: effectImageUrl(slot.uri), x: -nw / 2 + 3, y: -bh / 2 + 3, width: nw - 6, height: bh - 6, preserveAspectRatio: "xMidYMid meet" }));
        else {
          const lines = wrap2((slot && (slot.name || slot.label)) || id);
          lines.forEach((s, i) => { const tx = sv("text", { y: lines.length === 1 ? 4 : i * 14 - 2 }); tx.textContent = s; n.appendChild(tx); });
        }
        if (slot && slot.bypassed) n.appendChild(sv("rect", { class: "bypmark", x: -nw / 2, y: -bh / 2, width: nw, height: bh, rx: 10 }));
        if (g.mixed.has(id)) { const m = sv("text", { class: "mix", x: nw / 2 - 6, y: -NH / 2 + 13 }); m.textContent = "Σ"; n.appendChild(m); }
        if (g.spread.has(id)) { const m = sv("text", { class: "spr", x: -nw / 2 + 6, y: -NH / 2 + 13 }); m.textContent = "⇉"; n.appendChild(m); }
        n.appendChild(sv("title")).textContent = ((slot && (slot.name || slot.label)) || id) + (g.mixed.has(id) ? " — several sources into one input (a mix)" : "") + (g.spread.has(id) ? " — one signal split over several inputs" : "");
        n.addEventListener("click", () => { setGraph(false); const card = cards.get(id); if (card) card.el.scrollIntoView({ block: "start", behavior: "smooth" }); });
      }
      nodes.push(n);
    }
    const svg = sv("svg", { id: "gsvg", viewBox: `0 0 ${L.W} ${L.H}` }, [
      ...edges, ...nodes]);
    box.appendChild(svg);
    for (const [pth, kind, dbl, col] of arrowPaths) {                                             // the direction arrow sits in the middle of every line
      const len = pth.getTotalLength(); if (len < 16) continue;
      const m = pth.getPointAtLength(len / 2), m1 = pth.getPointAtLength(len / 2 - 1), m2 = pth.getPointAtLength(len / 2 + 1);
      const ang = Math.atan2(m2.y - m1.y, m2.x - m1.x) * 180 / Math.PI;
      svg.appendChild(sv("path", { class: "arr k-" + kind, d: dbl ? "M-3,-2.5 L3,0 L-3,2.5 z" : "M-4,-4 L5,0 L-4,4 z", transform: `translate(${m.x},${m.y}) rotate(${ang})`, ...(col ? { style: `fill:${col}` } : {}) }));
    }
    if (g.loose.length) {
      const l = document.createElement("div"); l.className = "gloose";
      l.innerHTML = '<div class="gloose-t">No audio connections</div>';
      const w = document.createElement("div"); w.className = "gloose-l";
      g.loose.forEach((id) => { const s = st.slots.get(id), b = document.createElement("button"); b.textContent = (s && (s.name || s.label)) || id; b.addEventListener("click", () => { setGraph(false); const c = cards.get(id); if (c) c.el.scrollIntoView({ block: "start", behavior: "smooth" }); }); w.appendChild(b); });
      l.appendChild(w); box.appendChild(l);
    }
  }
  st.rail = prefLoad("rail", [false])[0] === true;                                       // the links rail is optional; the choice is remembered
  $("railbtn").classList.toggle("on", st.rail);
  $("railbtn").addEventListener("click", () => { st.rail = !st.rail; prefSave("rail", [st.rail]); $("railbtn").classList.toggle("on", st.rail); scheduleRail(); });
  st.sliders = prefLoad("sliders", [false])[0] === true;                              // sliders instead of knobs; remembered
  const MODE_LABEL = { accordion: "Auto-collapse", multi: "Keep open", popup: "Popups" };
  const showAcBtn = () => { $("acbtn").textContent = MODE_LABEL[st.mode]; $("acbtn").dataset.state = st.mode; };
  showAcBtn();
  $("acbtn").addEventListener("click", () => {                                                       // cycles: auto-collapse -> keep open -> popups
    const order = ["accordion", "multi", "popup"];
    st.mode = order[(order.indexOf(st.mode) + 1) % 3]; prefSave("mode", [st.mode]); showAcBtn();
    closePopup();
    if (st.mode === "popup") st.open.clear();
    else if (st.mode === "accordion" && st.open.size > 1) { const last = [...st.open].pop(); st.open.clear(); st.open.add(last); }   // keep only the last opened one
    else if (st.mode === "multi") saveOpen();                                                       // from now on the expanded slots are remembered
    scheduleRender();
  });
  const showSlBtn = () => { $("slbtn").textContent = st.sliders ? "Sliders" : "Knobs"; $("slbtn").dataset.state = st.sliders ? "sliders" : "knobs"; };   // the label names the current mode
  showSlBtn();
  $("slbtn").addEventListener("click", () => { st.sliders = !st.sliders; prefSave("sliders", [st.sliders]); showSlBtn(); scheduleRender(); });
  $("graphbtn").addEventListener("click", () => setGraph(!document.body.classList.contains("graph-open")));
  $("graph-close").addEventListener("click", () => setGraph(false));
  $("logbtn").addEventListener("click", () => setLog(!document.body.classList.contains("log-open")));
  $("log-close").addEventListener("click", () => setLog(false));
  $("logbg").addEventListener("click", () => { setLog(false); setGraph(false); });
  $("log-clear").addEventListener("click", () => { $log.textContent = ""; });
  function setStatus(t) { $("status").textContent = t; }
  function stripPrefix(s) { return s.startsWith(GRAPH_PREFIX) ? s.slice(GRAPH_PREFIX.length) : s; }

  // ---------- REST ----------
  async function apiGet(path, params = {}) {
    const q = new URLSearchParams(params).toString();
    const r = await fetch(`${st.base}${path}${q ? "?" + q : ""}`);
    if (!r.ok) throw new Error(`${path} -> ${r.status}`);
    return r.json();
  }
  function effectList() { return apiGet("/effect/list"); }                      // mod_client.effect_list
  function effectGet(uri) { return apiGet("/effect/get", { uri }); }
  function effectImageUrl(uri) { return `${st.base}/effect/image/thumbnail.png?uri=${encodeURIComponent(uri)}`; }
  function effectAdd(label, uri, x, y) { return apiGet(`/effect/add//graph/${label}`, { uri, x, y }); }
  const presetCall = (what, label, params) => apiGet(`/effect/preset/${what}//graph/${label}`, params);
  function effectRemove(label) { return apiGet(`/effect/remove//graph/${label}`); }

  // ---------- WS commands ----------
  function wsSend(text) {
    if (!st.ws || st.ws.readyState !== WebSocket.OPEN) { log("not connected, command skipped"); return false; }
    st.ws.send(text);
    return true;
  }
  const isDemo = (label) => { const sl = st.slots.get(label); return !!(sl && sl.demo); };   // synthetic slots stay local
  function effectParamSet(label, symbol, value) { return isDemo(label) ? false : wsSend(`param_set /graph/${label}/${symbol} ${value}`); }
  function effectBypass(label, bypass) { return effectParamSet(label, ":bypass", bypass ? 1 : 0); }
  function effectPatchSet(label, uri, path) { return isDemo(label) ? false : wsSend(`patch_set /graph/${label} ${uri} p ${path}`); }   // 'p' = atom:Path
  function effectPosition(label, x, y) { return wsSend(`plugin_pos /graph/${label} ${Number(x)} ${Number(y)}`); }

  // ---------- WS events ----------
  function parseWs(message) {
    const parts = message.split(/\s+/);
    switch (parts[0]) {
      case "add":            // add /graph/label uri x y ...
        if (parts.length >= 3) return { type: "add", label: stripPrefix(parts[1]), uri: parts[2],
                                        x: parseFloat(parts[3]) || 0, y: parseFloat(parts[4]) || 0,
                                        bypassed: Number(parts[5]) > 0 };   // initial bypass state is the 5th field after the uri
        return null;
      case "remove":         // remove /graph/label | remove :all
        if (parts[1] === ":all") return { type: "removeAll" };
        return parts[1] ? { type: "remove", label: stripPrefix(parts[1]) } : null;
      case "plugin_pos":     // plugin_pos /graph/label x y
        return { type: "pos", label: stripPrefix(parts[1]), x: parseFloat(parts[2]), y: parseFloat(parts[3]) };
      case "param_set":      // param_set /graph/label symbol value
        return { type: "param", label: stripPrefix(parts[1]), symbol: parts[2], value: parseFloat(parts[3]) };
      case "patch_set": {    // patch_set /graph/label <writable 0|1> <uri> <type char> <value (may contain spaces)>
        const m = /^patch_set (\S+) (\d) (\S+) (\S) ([\s\S]*)$/.exec(message);
        return m ? { type: "patch", label: stripPrefix(m[1]), uri: m[3], vtype: m[4], value: m[5] } : null;
      }
      case "output_set":     // output_set /graph/label symbol value   (monitored output ports)
        return { type: "output", label: stripPrefix(parts[1]), symbol: parts[2], value: parseFloat(parts[3]) };
      case "stats":          // stats <cpu %> <xruns>
        return { type: "stats", cpu: parseFloat(parts[1]), xruns: parseInt(parts[2], 10) };
      case "sys_stats":      // sys_stats <ram %> <cpu kHz|0> <temp m°C|0>   (devices only)
        return { type: "sysStats", mem: parseFloat(parts[1]), freq: parseInt(parts[2], 10) || 0, temp: parseInt(parts[3], 10) || 0 };
      case "transport":      // transport <rolling 0|1> <beats per bar> <bpm> <sync mode>
        return { type: "transport", rolling: Number(parts[1]) !== 0, bpb: parseFloat(parts[2]), bpm: parseFloat(parts[3]) };
      case "preset":         // preset /graph/label <uri | null>: the plugin's current preset changed
        return parts[1] ? { type: "preset", label: stripPrefix(parts[1]), uri: parts[2] && parts[2] !== "null" ? parts[2] : "" } : null;
      case "loading_start": return { type: "loadingStart" };
      case "add_hw_port":    // add_hw_port /graph/capture_1 audio 0 Capture_1 1   (dir 0 = source/capture, 1 = sink/playback)
        return parts[1] ? { type: "hwPort", path: stripPrefix(parts[1]), kind: parts[2], dir: Number(parts[3]) } : null;
      case "remove_hw_port": return parts[1] ? { type: "hwPortRemove", path: stripPrefix(parts[1]) } : null;
      case "connect": case "disconnect":      // connect /graph/<a>/<port> /graph/<b>/<port>   (replayed for the whole graph on connect)
        return parts[2] ? { type: parts[0], src: stripPrefix(parts[1]), dst: stripPrefix(parts[2]) } : null;
      default: return null;  // stats, transport, add_hw_port, connect, ...
    }
  }

  // ---------- model ----------
  function ensureSlot(label, uri, x, y, bypassed = false) {
    const s = st.slots.get(label) || { label, uri, x, y, bypassed, name: label, controls: new Map(), values: new Map(), files: new Map(), fileValues: new Map(), outputs: new Map(), outputValues: new Map() };
    Object.assign(s, { uri, x, y, bypassed });
    st.slots.set(label, s);
    applyMeta(s);
    return s;
  }

  // controls from /effect/get (ports.control.input, ranges.{minimum,maximum,default})
  function applyMeta(slot) {
    const data = st.meta.get(slot.uri);
    if (!data) return;
    slot.name = data.name || slot.label;
    slot.brand = data.brand || "";
    slot.controls = new Map();
    const inputs = (data.ports && data.ports.control && data.ports.control.input) || [];
    // gui.ports = the ports the plugin author put on the MOD panel; empty/missing for plugins without a curated panel
    const panelSyms = new Set(((data.gui && data.gui.ports) || []).map((q) => q.symbol));
    for (const p of inputs) {
      if (p.valid === false || p.symbol.startsWith(":")) continue;
      const props = p.properties || [];
      if (props.includes("notOnGUI")) continue;                 // hidden in the official UI too
      const r = p.ranges || {};
      const points = (p.scalePoints || []).filter((sp) => sp.valid !== false)
                       .map((sp) => ({ value: Number(sp.value), label: sp.label }));
      const min = Number(r.minimum), max = Number(r.maximum);
      const kind = props.includes("trigger") ? "trigger"
                 : points.length >= 2 ? "enum"
                 : props.includes("toggled") ? "toggle" : "knob";
      slot.controls.set(p.symbol, {
        symbol: p.symbol,
        name: p.name || p.symbol,
        kind, points,
        group: ((data.portGroups || []).find((g) => g.uri && g.uri === p.group) || {}).name || "",      // LV2 port group name, when the plugin declares one
        inPanel: panelSyms.size === 0 || panelSyms.has(p.symbol),
        integer: props.includes("integer") || props.includes("enumeration"),
        log: props.includes("logarithmic") && min > 0 && max > min,
        def: Number(r.default),
        min, max,
        unit: (p.units && p.units.symbol) || "",
        value: slot.values.has(p.symbol) ? slot.values.get(p.symbol) : Number(r.default),
      });
    }
    // output ports (meters, readouts): MOD streams them as output_set
    slot.outputs = new Map();
    for (const p of (data.ports && data.ports.control && data.ports.control.output) || []) {
      const props = p.properties || [];
      if (p.valid === false || props.includes("notOnGUI") || props.includes("reportsLatency")) continue;
      const r = p.ranges || {};
      slot.outputs.set(p.symbol, {
        symbol: p.symbol, name: p.name || p.symbol,
        min: Number(r.minimum), max: Number(r.maximum), def: Number(r.default),
        unit: (p.units && p.units.symbol) || "",
        integer: props.includes("integer") || props.includes("enumeration"),
        points: (p.scalePoints || []).filter((sp) => sp.valid !== false).map((sp) => ({ value: Number(sp.value), label: sp.label })),
        enumeration: props.includes("enumeration"),
        value: slot.outputValues.has(p.symbol) ? slot.outputValues.get(p.symbol) : Number(r.default),
      });
    }
    // other writable patch parameters (text, numbers, switches): Notes text / font height, ...
    const ATOM = "http://lv2plug.in/ns/ext/atom#", KINDS = { String: ["text", "s"], Int: ["int", "i"], Long: ["int", "l"], Float: ["float", "f"], Double: ["float", "g"], Bool: ["bool", "b"] };
    slot.props = new Map();
    for (const q of data.parameters || []) {
      const k = q.writable && q.type && q.type.startsWith(ATOM) && KINDS[q.type.slice(ATOM.length)];
      if (!k) continue;
      const known = slot.patchValues && slot.patchValues.get(q.uri), rg = q.ranges || {};
      slot.props.set(q.uri, { uri: q.uri, name: q.label || q.shortName || "Value", kind: k[0], tchar: k[1], min: rg.minimum, max: rg.maximum, unit: (q.units && q.units.symbol) || "", value: known ? known[1] : (rg.default ?? "") });
      if (!known && !slot.demo) wsSend(`patch_get /graph/${slot.label} ${q.uri}`);            // ask MOD for the current value
    }
    // LV2 patch parameters holding a file (atom:Path): NAM models, cab IRs, sf2, ...
    slot.files = new Map();
    for (const q of data.parameters || []) {
      if (!q.writable || q.type !== ATOM_PATH) continue;
      slot.files.set(q.uri, { uri: q.uri, name: q.label || q.shortName || "File", fileTypes: q.fileTypes || [],
                              value: slot.fileValues.get(q.uri) || "" });
    }
  }

  async function loadMeta(uri) {
    if (st.meta.has(uri)) return;
    try {
      st.meta.set(uri, await effectGet(uri));
      for (const s of st.slots.values()) if (s.uri === uri) applyMeta(s);
      scheduleRender();
    } catch (e) { log(`effect/get: ${e.message}`); }
  }

  // ---------- status chips (cpu / xruns / ram / clock / transport) ----------
  const stat = { xruns: 0, flashTimer: 0 };
  function setBar(id, pct, label) {
    const el = $(id);
    el.hidden = false;
    el.querySelector("i").style.width = Math.min(100, Math.max(0, pct)) + "%";
    el.querySelector("span").textContent = label;
    el.classList.toggle("warn", pct >= 60 && pct < 85);
    el.classList.toggle("hot", pct >= 85);
  }
  function updateStats(ev) {
    switch (ev.type) {
      case "stats": {
        setBar("s-cpu", ev.cpu, `CPU ${ev.cpu.toFixed(1)}%`);
        const xr = $("s-xr");
        if (ev.xruns > stat.xruns) {                       // new xrun: flash like the official UI
          xr.classList.add("flash");
          clearTimeout(stat.flashTimer);
          stat.flashTimer = setTimeout(() => xr.classList.remove("flash"), 500);
        }
        stat.xruns = ev.xruns;
        xr.textContent = ev.xruns === 1 ? "1 Xrun" : `${ev.xruns} Xruns`;
        xr.classList.toggle("bad", ev.xruns > 0);
        break;
      }
      case "sysStats": {
        setBar("s-ram", ev.mem, `RAM ${ev.mem.toFixed(0)}%`);
        const parts = [];
        if (ev.freq) parts.push(`${(ev.freq / 1e6).toFixed(1)} GHz`);
        if (ev.temp) parts.push(`${Math.round(ev.temp / 1000)} °C`);
        $("s-sys").hidden = parts.length === 0;
        $("s-sys").textContent = parts.join(" / ");
        break;
      }
      case "preset": {
        const sl = st.slots.get(ev.label); if (sl) { sl.preset = ev.uri; if (presetsFor === sl.label) renderPresets(); }
        break;
      }
      case "transport": {
        const el = $("s-bpm");
        el.hidden = false;
        st.transport = { rolling: ev.rolling, bpm: ev.bpm, bpb: ev.bpb }; el.style.cursor = "pointer"; el.title = "Transport: tempo, time signature, play / stop";
        syncTransportSheet();
        break;
      }
    }
  }
  $("s-xr").addEventListener("click", async () => {
    if (!stat.xruns) return;
    try {
      await fetch(`${st.base}/reset_xruns/`, { method: "POST" });
      stat.xruns = 0;
      $("s-xr").textContent = "0 Xruns"; $("s-xr").classList.remove("bad");
    } catch (e) { log(`reset_xruns: ${e.message}`); }
  });

  function applyEvent(ev) {
    if (ev.type === "stats" || ev.type === "sysStats" || ev.type === "transport") { updateStats(ev); return; }
    if (ev.type === "output") {                // high rate: update the widget in place, never re-render
      const sl = st.slots.get(ev.label);
      if (!sl) return;
      sl.outputValues.set(ev.symbol, ev.value);
      postSkin(sl, { type: "output", symbol: ev.symbol, value: ev.value });
      const o = sl.outputs.get(ev.symbol);
      if (o) { o.value = ev.value; if (o.redraw) o.redraw(); }
      return;
    }
    if (ev.type === "connect" || ev.type === "disconnect" || ev.type === "hwPort" || ev.type === "hwPortRemove") {
      if (ev.type === "connect") st.edges.add(ev.src + " " + ev.dst);
      else if (ev.type === "disconnect") st.edges.delete(ev.src + " " + ev.dst);
      else if (ev.type === "hwPort") st.hw.set(ev.path, { kind: ev.kind, dir: ev.dir });
      else st.hw.delete(ev.path);
      refreshGraph();
      return;
    }
    switch (ev.type) {
      case "loadingStart":
        st.slots.clear(); st.edges.clear();
        break;
      case "add":
        if (st.mode === "multi" && !st.slots.has(ev.label) && st.saved.includes(ev.label)) st.open.add(ev.label);   // restore the remembered state (only without auto-collapse)
        ensureSlot(ev.label, ev.uri, ev.x, ev.y, ev.bypassed);
        loadMeta(ev.uri);
        break;
      case "remove":
        st.slots.delete(ev.label); st.open.delete(ev.label);
        for (const k of [...st.edges]) if (k.split(" ").some((p) => p.split("/")[0] === ev.label)) st.edges.delete(k);
        break;
      case "removeAll": st.slots.clear(); st.open.clear(); st.edges.clear(); break;
      case "pos": {
        const s = st.slots.get(ev.label);
        if (!s) break;
        s.x = ev.x; s.y = ev.y;
        if (orderChanged()) break;           // order changed -> reorder cards
        return;
      }
      case "patch": {
        const s = st.slots.get(ev.label);
        if (s) { (s.patchValues ||= new Map()).set(ev.uri, [ev.vtype, ev.value]); postSkin(s, { type: "patch", uri: ev.uri, vtype: ev.vtype, value: ev.value }); }   // remembered, so a skin that loads later (e.g. Notes text) gets it in "init"
        const pr = s && s.props && s.props.get(ev.uri);                              // a plain (non-file) patch parameter, e.g. the Notes text
        if (pr) { pr.value = ev.value; if (pr.sync) pr.sync(); return; }
        if (!s || ev.vtype !== "p") break;
        s.fileValues.set(ev.uri, ev.value);
        const f = s.files.get(ev.uri);
        if (f) f.value = ev.value;
        return touchCard(s);                 // only this card, no list render
      }
      case "param": {
        const s = st.slots.get(ev.label);
        if (!s) break;
        if (ev.symbol === ":bypass") { s.bypassed = ev.value > 0; postSkin(s, { type: "param", symbol: ":bypass", value: s.bypassed ? 1 : 0 }); return touchCard(s); }
        s.values.set(ev.symbol, ev.value);
        postSkin(s, { type: "param", symbol: ev.symbol, value: ev.value });
        const c = s.controls.get(ev.symbol);
        if (c && st.dragging !== `${ev.label}/${ev.symbol}`) { c.value = ev.value; if (c.redraw) c.redraw(); }
        return;                              // knob redrawn in place, nothing else to do
      }
      default: return;
    }
    scheduleRender();
  }

  // same key as GridLayoutManager.get_clustered_rows: y, then x, then label
  function orderedSlots() {
    return [...st.slots.values()].sort((a, b) => (a.y - b.y) || (a.x - b.x) || a.label.localeCompare(b.label));
  }

  // what the rack shows: slots with signal ports first (router order), then the ones without any port (Notes, ...) in their own group
  function displaySlots() {
    const all = orderedSlots(), sig = all.filter(hasSignalPorts);
    return { list: [...sig, ...all.filter((x) => !hasSignalPorts(x))], nSig: sig.length };
  }

  // ---------- connection ----------
  function connect() {
    // "host:port" as typed; a bare host means the MOD port. By default we use the
    // page's own origin (served through serve.py), which is same-origin with MOD.
    const typed = $("host").value.trim() || location.host || `127.0.0.1:${PORT}`;
    const hostPort = typed.includes(":") ? typed : `${typed}:${PORT}`;
    st.base = `http://${hostPort}`;
    st.wsUrl = `ws://${hostPort}/websocket`;
    if (st.ws) { st.ws.onclose = null; st.ws.close(); }
    clearTimeout(st.reconnectTimer);
    st.manualClose = false;
    setStatus(`connecting to ${st.wsUrl}…`);
    const ws = new WebSocket(st.wsUrl);
    st.ws = ws;
    ws.onopen = () => {
      st.slots.clear();                       // MOD replays the full state on connect
      setStatus(`connected: ${st.wsUrl}`); $("connect").textContent = "Disconnect"; log("open");
    };
    ws.onclose = () => {
      if (st.ws !== ws) return;
      setStatus("disconnected"); $("connect").textContent = "Connect"; log("close");
      if (!st.manualClose) {                  // auto-reconnect (proxy/MOD restart, idle drop)
        st.reconnectTimer = setTimeout(connect, 1000);
        setStatus("disconnected, reconnecting…");
      }
    };
    ws.onerror = () => setStatus("connection error");
    ws.onmessage = (e) => {
      const ev = parseWs(e.data);
      if (ev) applyEvent(ev);
    };
  }

  // ---------- render ----------
  function scheduleRender() {
    if (st.renderQueued) return;
    st.renderQueued = true;
    requestAnimationFrame(() => { st.renderQueued = false; if (st.reorder) { st.renderPending = true; return; } renderChain(); });
  }

  // Dominant colour of the thumbnail -> dark tinted gradient for the slot background.
  // Needs a same-origin image (served through serve.py); cross-origin taints the canvas.
  function dominantTint(img) {
    try {
      const W = 24, H = 24;
      const cv = document.createElement("canvas");
      cv.width = W; cv.height = H;
      const ctx = cv.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, W, H);
      const d = ctx.getImageData(0, 0, W, H).data;
      let r = 0, g = 0, b = 0, sum = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 128) continue;                       // skip transparent pixels
        const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
        const sat = mx === 0 ? 0 : (mx - mn) / mx;
        const w = 0.05 + sat * sat;                         // favour colourful pixels
        r += d[i] * w; g += d[i + 1] * w; b += d[i + 2] * w; sum += w;
      }
      if (!sum) return null;
      r /= 255 * sum; g /= 255 * sum; b /= 255 * sum;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, dl = mx - mn;
      let h = 0;
      if (dl) {
        if (mx === r) h = ((g - b) / dl) % 6; else if (mx === g) h = (b - r) / dl + 2; else h = (r - g) / dl + 4;
        h = Math.round(h * 60); if (h < 0) h += 360;
      }
      const sat = dl === 0 ? 0 : dl / (1 - Math.abs(2 * l - 1));
      const S = Math.round(Math.min(sat, 0.7) * 100);       // keep it muted
      return `hsl(${h} ${S}% 20%)`;                         // flat, darkened dominant colour
    } catch (e) { return null; }                            // tainted canvas etc.
  }

  // Cards are kept per slot label and updated in place: a toggle/knob/event only touches the
  // fields that changed, so thumbnails are never reloaded and knobs are not rebuilt.
  const cards = new Map();    // label -> { el, slot, idx, lbl, sub, byp, img, sig, extra }

  // remember which slots are expanded: the ids of the current slots are replaced, the ids of other pedalboards are kept
  function saveOpen() { if (st.accordion || st.popups) return; st.saved = st.saved.filter((l) => !st.slots.has(l)).concat([...st.open]).slice(-300); prefSave("open", st.saved); }
  async function removeSlot(slot) {
    if (slot.demo) { log("demo slot: nothing is removed in MOD"); return; }
    if (!confirm(`Delete ${slot.name || slot.label}?`)) return;
    st.saved = st.saved.filter((l) => l !== slot.label); prefSave("open", st.saved);        // deleted by the user: forget it
    try { await effectRemove(slot.label); log(`remove ${slot.label}`); }
    catch (e) { log(`remove failed: ${e.message || e}`); }
  }

  async function clearAll() {
    const all = [...st.slots.values()].filter((s) => !s.demo);
    if (!all.length) { log("nothing to clear"); return; }
    if (!confirm(`Delete ALL ${all.length} plugins?`)) return;
    for (const s of all) {
      st.saved = st.saved.filter((l) => l !== s.label);
      try { await effectRemove(s.label); log(`remove ${s.label}`); }
      catch (e) { log(`remove failed: ${e.message || e}`); }
    }
    prefSave("open", st.saved);
  }

  // popups mode: the card itself is shown as a full-screen dialog (between the header and the footer), so every
  // update (values, skin, bypass) keeps working; closing puts it back into the list
  function openPopup(slot) {
    st.popup = slot.label; st.open.clear(); st.open.add(slot.label);
    document.body.classList.add("popup-open"); scheduleRender(); scheduleRail();
  }
  function closePopup() {
    if (!st.popup) return;
    const label = st.popup; st.popup = null; st.open.delete(label);
    document.body.classList.remove("popup-open"); scheduleRender(); scheduleRail();
  }
  function createCard(slot) {
    setTimeout(() => { const c = cards.get(slot.label); if (c) railRO.observe(c.el); }, 0);
    const el = document.createElement("div");
    el.innerHTML = `
      <div class="head">
        <div class="grip" title="Drag">⠿</div>
        <div class="idx"></div>
        <img class="thumb" alt="">
        <div class="name"><div class="lbl"></div><div class="sub"></div></div>
        <button class="bypass"></button>
        <button class="popclose" title="Close">✕</button>
      </div>`;
    const c = { el, slot, sig: "", extra: [], tinted: false,
                idx: el.querySelector(".idx"), lbl: el.querySelector(".lbl"), sub: el.querySelector(".sub"),
                byp: el.querySelector(".bypass"), img: el.querySelector(".thumb") };

    const applyTint = () => {
      const tint = st.colors.get(slot.uri);
      if (tint) { el.style.background = tint; c.tinted = true; refreshGraph(); }
    };
    c.applyTint = applyTint;
    c.img.onerror = () => { c.img.style.visibility = "hidden"; };
    c.img.onload = () => {
      if (!st.colors.has(slot.uri)) { const t = dominantTint(c.img); if (t) st.colors.set(slot.uri, t); }
      applyTint();
    };
    c.img.src = effectImageUrl(slot.uri);                    // set once per card
    if (c.img.complete && c.img.naturalWidth) c.img.onload();
    applyTint();

    el.querySelector(".grip").addEventListener("pointerdown", (e) => {
      const grip = e.currentTarget, pid = e.pointerId;
      const begin = (y) => {
        if (st.open.size) {                 // collapse everything so the list is short and easy to reorder
          const top0 = el.getBoundingClientRect().top;
          st.open.clear(); saveOpen();
          renderChain();
          window.scrollBy(0, el.getBoundingClientRect().top - top0);   // keep the dragged card under the pointer
        }
        const { list, nSig } = displaySlots(), from = list.indexOf(slot);
        startDrag({ preventDefault() {}, currentTarget: grip, pointerId: pid, clientY: y }, el, list, from,
                  from < nSig ? [0, nSig - 1] : [nSig, list.length - 1]);      // a slot stays inside its own group
      };
      if (e.pointerType === "mouse") { e.preventDefault(); return begin(e.clientY); }
      // touch/pen: hold ~350 ms to start dragging, so scrolling over the handle doesn't reorder
      let y = e.clientY, x0 = e.clientX, armed = true;
      const stop = () => { armed = false; clearTimeout(t); grip.removeEventListener("pointermove", mv);
        grip.removeEventListener("pointerup", stop); grip.removeEventListener("pointercancel", stop); };
      const mv = (ev) => { y = ev.clientY; if (Math.abs(ev.clientX - x0) + Math.abs(ev.clientY - e.clientY) > 10) stop(); };
      const t = setTimeout(() => {
        if (!armed) return;
        stop();
        if (navigator.vibrate) navigator.vibrate(15);
        begin(y);
      }, 350);
      grip.addEventListener("pointermove", mv);
      grip.addEventListener("pointerup", stop);
      grip.addEventListener("pointercancel", stop);
    });
    // long press (or right click) on the header -> action menu
    const headEl = el.querySelector(".head");
    let lpTimer = 0, lpX = 0, lpY = 0;
    const lpCancel = () => { clearTimeout(lpTimer); lpTimer = 0; };
    headEl.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".grip, .bypass") || (e.pointerType === "mouse" && e.button !== 0)) return;
      lpX = e.clientX; lpY = e.clientY;
      lpCancel();
      lpTimer = setTimeout(() => { lpTimer = 0; c.lpAt = Date.now(); if (navigator.vibrate) navigator.vibrate(15); openSlotMenu(slot); }, 500);
    });
    headEl.addEventListener("pointermove", (e) => { if (lpTimer && Math.hypot(e.clientX - lpX, e.clientY - lpY) > 8) lpCancel(); });
    ["pointerup", "pointercancel", "pointerleave"].forEach((n) => headEl.addEventListener(n, lpCancel));
    headEl.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (e.target.closest(".grip")) return;
      lpCancel(); c.lpAt = Date.now(); openSlotMenu(slot);
    });
    el.querySelector(".head").addEventListener("click", (e) => {
      if (c.lpAt && Date.now() - c.lpAt < 700) return;      // the click that ends a long press
      const t = e.target;
      if (t.classList.contains("grip")) return;
      if (t.classList.contains("bypass")) {
        const next = !slot.bypassed;
        slot.bypassed = next;            // optimistic; MOD echoes param_set :bypass
        effectBypass(slot.label, next);
        postSkin(slot, { type: "param", symbol: ":bypass", value: next ? 1 : 0 });
        updateCard(c, slot, c.idxNum);   // only this button changes
        return;
      }
      if (st.popups) { if (st.popup === slot.label) closePopup(); else openPopup(slot); return; }     // popups: a full-screen dialog instead of expanding
      if (st.open.has(slot.label)) { st.open.delete(slot.label); saveOpen(); }
      else {
        if (st.accordion) st.open.clear();
        st.open.add(slot.label); saveOpen();
        // bring the expanded slot right under the sticky header so the whole panel is visible
        setTimeout(() => el.scrollIntoView({ block: "start", behavior: "smooth" }), 250);
      }
      scheduleRender();
    });
    return c;
  }

  // ---------- MOD GUI (modgui) in an isolated iframe ----------
  // The official modgui engine needs jQuery 1.9, a global `desktop` and its own CSS, so each expanded slot
  // gets modgui-embed.html in an iframe and we talk to it by postMessage. This page keeps the single MOD
  // websocket: host events are forwarded down, control changes come back up and are sent to MOD here.
  const hasModgui = (slot) => !!(st.meta.get(slot.uri) && st.meta.get(slot.uri).gui && st.meta.get(slot.uri).gui.iconTemplate);
  const wantsModSkin = (slot) => hasModgui(slot) && st.skin.get(slot.uri) === "mod";

  function postSkin(slot, msg) {
    const k = slot && slot.skin;
    if (k && k.ready && k.frame.contentWindow) k.frame.contentWindow.postMessage(msg, location.origin);
  }
  // height available for one plugin panel: the window minus the sticky header and the slot's own head
  function skinMaxH() {
    const hdr = document.querySelector("header");
    return Math.max(240, window.innerHeight - (hdr ? hdr.offsetHeight : 0) - ($("stats").parentElement.offsetHeight || 0) - 115);   // 115 = slot head + gaps
  }
  window.addEventListener("resize", () => { for (const sl of st.slots.values()) postSkin(sl, { type: "viewport", maxh: skinMaxH() }); });
  function sendSkinInit(slot) {
    postSkin(slot, {
      type: "init", bypassed: slot.bypassed, maxh: skinMaxH(),
      values: [...slot.values.entries()],
      outputs: [...slot.outputValues.entries()],
      files: [...slot.fileValues.entries()].map(([u, v]) => [u, "p", v]),
      patches: [...(slot.patchValues || new Map()).entries()].map(([u, [t, v]]) => [u, t, v]),
    });
  }
  function buildSkin(slot) {
    const box = document.createElement("div");
    box.className = "params skin-box";
    const f = document.createElement("iframe");
    f.className = "skinframe";
    f.title = slot.name || slot.label;
    f.src = `/modgui-embed.html?label=${encodeURIComponent(slot.label)}&uri=${encodeURIComponent(slot.uri)}&bypassed=${slot.bypassed ? 1 : 0}`;
    f.style.height = Math.min(st.skinH.get(slot.uri) || 140, skinMaxH()) + "px";   // last known size, so the box does not jump
    slot.skin = { frame: f, ready: false, box };
    box.classList.add("loading");                      // spinner until the panel is measured and fitted
    const spin = document.createElement("div"); spin.className = "spin";
    box.appendChild(f); box.appendChild(spin);
    slot.skin.reveal = () => box.classList.remove("loading");
    setTimeout(slot.skin.reveal, 6000);                // never hide the frame for good
    return box;
  }
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (e.origin !== location.origin || !m || m.src !== "modgui") return;
    const slot = st.slots.get(m.label);
    if (!slot || !slot.skin || e.source !== slot.skin.frame.contentWindow) return;
    switch (m.type) {
      case "ready": slot.skin.ready = true; sendSkinInit(slot); break;
      case "size": slot.skin.frame.style.height = m.height + "px"; if (m.height > 0 && st.skinH.get(slot.uri) !== m.height) { st.skinH.set(slot.uri, m.height); prefSave("skinH", [...st.skinH]); } if (!slot.skin.settling) { const k = slot.skin; k.settling = true; setTimeout(() => k.reveal(), 150); }   // let the embed's first re-fits (fonts, images) settle
        break;
      case "error": log(`modgui ${slot.label}: ${m.message}`); slot.skin.reveal(); break;
      case "change":
        if (m.symbol === ":bypass") {
          slot.bypassed = Number(m.value) > 0;
          effectBypass(slot.label, slot.bypassed);
          touchCard(slot);
        } else {
          slot.values.set(m.symbol, m.value);
          const c = slot.controls.get(m.symbol);
          if (c) c.value = m.value;
          effectParamSet(slot.label, m.symbol, m.value);
        }
        break;
      case "patchSet": if (!slot.demo) wsSend(`patch_set /graph/${slot.label} ${m.uri} ${m.vtype} ${m.value}`); break;
      case "patchGet": if (!slot.demo) wsSend(`patch_get /graph/${slot.label} ${m.uri}`); break;
    }
  });

  // does the plugin have any audio / MIDI / CV port? (unknown until /effect/get has arrived: assume yes)
  function hasSignalPorts(slot) {
    const m = st.meta.get(slot.uri);
    if (!m || !m.ports) return true;
    return ["audio", "midi", "cv"].some((k) => ["input", "output"].some((d) => ((m.ports[k] || {})[d] || []).length > 0));
  }

  function updateCard(c, slot, idx) {
    c.idxNum = idx;
    const isOpen = st.open.has(slot.label);
    c.el.className = "slot" + (isOpen ? " open" : "") + (st.popup === slot.label ? " popup" : "") + (c.el.classList.contains("dragging") ? " dragging" : "");
    c.idx.textContent = idx >= 0 ? idx + 1 : "";
    // friendly name (from /effect/get); the instance label (e.g. "screcord_13eEV0M0") is only a fallback
    c.lbl.textContent = slot.name || slot.label;
    c.sub.textContent = slot.brand || (slot.name && slot.name !== slot.label ? "" : slot.uri);
    c.byp.hidden = !hasSignalPorts(slot);                        // bypass means nothing for a plugin without audio / MIDI / CV ports (e.g. Notes)
    c.byp.className = "bypass" + (slot.bypassed ? " off" : "");
    c.byp.textContent = slot.bypassed ? "BYPASS" : "ON";
    if (!c.tinted) c.applyTint();

    // params + actions are rebuilt only when their structure changes (not on knob values)
    const useMod = isOpen && wantsModSkin(slot);
    const sig = !isOpen ? "" : useMod ? "mod|" + slot.uri : [
      "gen",
      st.meta.has(slot.uri) ? "m" : "-",
      [...slot.controls.keys()].join(","),
      st.allParams.has(slot.uri) ? "all" : "panel",
      st.sliders ? "sl" : "kn",
      [...(slot.props || new Map()).keys()].join(","),
      [...slot.outputs.keys()].join(","),
      [...slot.files.values()].map((f) => f.uri + "=" + f.value).join("|"),
    ].join("#");
    if (sig === c.sig) return;
    c.sig = sig;
    // the MOD GUI iframe is kept alive (just hidden) while the slot is collapsed, so re-opening is instant
    if (c.skinBox && (c.skinUri !== slot.uri || !wantsModSkin(slot))) {
      c.skinBox.remove(); c.skinBox = null; slot.skin = null;
    }
    if (c.skinBox && !isOpen) {                         // collapse: hide, keep
      c.skinBox.hidden = true; c.extra = [];
      return;
    }
    if (c.skinBox && useMod) {                          // expand: reuse the loaded iframe
      c.skinBox.hidden = false; c.extra = [c.skinBox];
      postSkin(slot, { type: "viewport", maxh: skinMaxH() });
      return;
    }
    c.extra.forEach((n) => n.remove());
    c.extra = [];
    slot.skin = null;
    if (!isOpen) return;
    const params = useMod ? buildSkin(slot) : buildParams(slot);
    if (useMod) { c.skinBox = params; c.skinUri = slot.uri; }
    c.el.appendChild(params);
    c.extra = [params];
  }

  // refresh just one card (bypass/file echoes)
  function touchCard(slot) {
    const c = cards.get(slot.label);
    refreshGraph();
    if (c && c.slot === slot && !st.reorder) updateCard(c, slot, c.idxNum);
    else scheduleRender();
  }
  // true when the card order in the DOM no longer matches the sorted slots
  function orderChanged() {
    const { list } = displaySlots(), kids = [...$("chain").children].filter((k) => k.classList.contains("slot"));
    return list.length !== kids.length || list.some((sl, i) => cards.get(sl.label)?.el !== kids[i]);
  }

  function renderChain() {
    const chain = $("chain");
    const { list, nSig } = displaySlots();
    if (st.popup && !st.slots.has(st.popup)) { st.popup = null; document.body.classList.remove("popup-open"); }
    refreshGraph();
    for (const [label, c] of cards) {
      if (st.slots.get(label) !== c.slot) { c.el.remove(); cards.delete(label); }   // removed or re-added
    }
    if (list.length === 0) { chain.innerHTML = '<div class="empty">No slots</div>'; return; }
    chain.querySelectorAll(":scope > .empty").forEach((n) => n.remove());
    const want = [];
    list.forEach((slot, idx) => {
      let c = cards.get(slot.label);
      if (!c) { c = createCard(slot); cards.set(slot.label, c); }
      updateCard(c, slot, idx < nSig ? idx : -1);                                    // the group without signal ports is not numbered
      if (idx === nSig && nSig < list.length) {                                       // a heading between the two groups
        let sep = chain.querySelector(":scope > .chain-sep");
        if (!sep) { sep = document.createElement("div"); sep.className = "chain-sep"; sep.textContent = "No signal ports"; }
        want.push(sep);
      }
      want.push(c.el);
    });
    if (nSig >= list.length) chain.querySelectorAll(":scope > .chain-sep").forEach((n) => n.remove());
    want.forEach((el, i) => { if (chain.children[i] !== el) chain.insertBefore(el, chain.children[i] || null); });   // reorder only if needed
  }

  // move list[from] to index `to`; the sorted (x,y) coordinates stay in place and are
  // re-assigned in the new order, so only the slots whose position changed are sent.
  function reorderSlots(list, from, to) {
    if (from === to || to < 0 || to >= list.length) return;
    const coords = list.map((s) => [s.x, s.y]);
    const next = list.slice();
    next.splice(to, 0, next.splice(from, 1)[0]);
    next.forEach((s, i) => {
      const [x, y] = coords[i];
      if (s.x !== x || s.y !== y) { s.x = x; s.y = y; effectPosition(s.label, x, y); }
    });
    scheduleRender();
  }

  // once a drag is active, stop the page from scrolling under the finger
  document.addEventListener("touchmove", (ev) => { if (st.reorder && ev.cancelable) ev.preventDefault(); }, { passive: false });
  // drag by the ⠿ handle (pointer events -> mouse + touch)
  function startDrag(e, card, list, from, bounds = [0, list.length - 1]) {
    e.preventDefault();
    const grip = e.currentTarget;
    const cards = Array.from($("chain").children).filter((k) => k.classList.contains("slot"));
    const rects = cards.map((c) => c.getBoundingClientRect());
    const startY = e.clientY;
    let to = from;
    st.reorder = true;
    card.classList.add("dragging");
    grip.setPointerCapture(e.pointerId);

    const GAP = 8, H = rects[from].height + GAP;
    const chain = $("chain");
    chain.classList.add("sorting");
    const shiftOthers = () => cards.forEach((c, i) => {
      let d = 0;
      if (to > from && i > from && i <= to) d = -H;
      if (to < from && i >= to && i < from) d = H;
      if (i !== from) c.style.transform = d ? `translateY(${d}px)` : "";
    });
    // where the dragged card rests once dropped (heights of cards may differ)
    const restOffset = () => to > from ? rects[to].bottom - rects[from].height - rects[from].top
                          : to < from ? rects[to].top - rects[from].top : 0;
    // rects are page-relative from drag start; scrolling during the drag counts as movement
    const scroll0 = window.scrollY;
    let lastY = e.clientY, raf = 0;
    const update = () => {
      const dy = (lastY - startY) + (window.scrollY - scroll0);
      card.style.transform = `translateY(${dy}px)`;
      const mid = rects[from].top + rects[from].height / 2 + dy;
      to = from;
      rects.forEach((r, i) => {
        if (i < from && mid < r.top + r.height / 2) to = Math.min(to, i);
        if (i > from && mid > r.top + r.height / 2) to = Math.max(to, i);
      });
      to = Math.max(bounds[0], Math.min(bounds[1], to));
      shiftOthers();
    };
    const move = (ev) => { lastY = ev.clientY; update(); };
    // auto-scroll when the pointer is near the top/bottom edge
    const EDGE = 90, MAX = 18;
    const tick = () => {
      const h = window.innerHeight;
      let v = 0;
      if (lastY < EDGE) v = -MAX * (1 - Math.max(lastY, 0) / EDGE);
      else if (lastY > h - EDGE) v = MAX * (1 - Math.max(h - lastY, 0) / EDGE);
      if (v) { window.scrollBy(0, v); update(); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    const finish = (cancel) => {
      chain.classList.remove("sorting");
      cards.forEach((c) => { c.style.transform = ""; c.classList.remove("settling"); });
      card.classList.remove("dragging");
      st.reorder = false;
      if (!cancel) reorderSlots(list, from, to);
      if (st.renderPending) { st.renderPending = false; scheduleRender(); }
    };
    const end = (ev) => {
      cancelAnimationFrame(raf);
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", end);
      grip.removeEventListener("pointercancel", end);
      if (ev.type === "pointercancel") return finish(true);
      // glide the dragged card into its slot, then commit
      card.classList.add("settling");
      card.style.transform = `translateY(${restOffset()}px)`;
      setTimeout(() => finish(false), 190);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
  }

  // ---------- knobs ----------
  const ARC_START = -135, ARC_END = 135;
  function polar(cx, cy, r, deg) {
    const a = (deg - 90) * Math.PI / 180;
    return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  }
  function arcPath(cx, cy, r, from, to) {
    const [x1, y1] = polar(cx, cy, r, from), [x2, y2] = polar(cx, cy, r, to);
    const large = (to - from) > 180 ? 1 : 0;
    return `M ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2}`;
  }

  // tap the value to type a number; returns nothing, calls apply(v) with the clamped value
  function editValue(valEl, c, apply) {
    valEl.style.cursor = "text";
    valEl.addEventListener("pointerdown", (e) => e.stopPropagation());
    valEl.addEventListener("click", () => {
      if (valEl.querySelector("input")) return;
      const inp = document.createElement("input");
      inp.type = "text"; inp.inputMode = c.unit === "note" ? "text" : "decimal"; inp.value = String(+c.value.toFixed(c.integer ? 0 : 4)); inp.placeholder = c.unit || "";
      inp.style.cssText = "width:6.5em;text-align:center;background:#000;color:#fff;border:1px solid var(--accent);border-radius:6px;padding:2px";
      let done = false;
      const fin = (ok) => {
        if (done) return; done = true;
        const v = parseTyped(inp.value, c);
        inp.remove(); valEl.textContent = "";
        if (ok && Number.isFinite(v)) apply(Math.min(c.max, Math.max(c.min, c.integer ? Math.round(v) : v)));
        else c.redraw && c.redraw();
      };
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") fin(true); else if (e.key === "Escape") fin(false); });
      inp.addEventListener("blur", () => fin(true));
      valEl.textContent = ""; valEl.appendChild(inp); inp.focus(); inp.select();
    });
  }
  const hasDef = (c) => Number.isFinite(c.def) && c.def >= c.min && c.def <= c.max;

  function makeKnob(slot, c) {
    const key = `${slot.label}/${c.symbol}`;
    const el = document.createElement("div");
    el.className = "knob";
    el.innerHTML = `
      <svg viewBox="0 0 84 84">
        <circle cx="42" cy="42" r="27" fill="rgba(0,0,0,0.45)" stroke="rgba(255,255,255,0.12)"></circle>
        <path class="track" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="7" stroke-linecap="round"></path>
        <path class="fill" fill="none" stroke="var(--accent)" stroke-width="7" stroke-linecap="round"></path>
        <line class="pointer" stroke="#eee" stroke-width="3" stroke-linecap="round"></line>
      </svg>
      <div class="kval"></div>
      <div class="kname"></div>`;
    el.querySelector(".kname").textContent = c.name;
    const cx = 42, cy = 42, r = 34;
    const track = el.querySelector(".track"), fill = el.querySelector(".fill"), ptr = el.querySelector(".pointer");
    track.setAttribute("d", arcPath(cx, cy, r, ARC_START, ARC_END));
    const span = c.max - c.min;
    const clamp01 = (t) => Math.min(1, Math.max(0, t));
    // value <-> 0..1 position on the arc (logarithmic ports are log-scaled, as in the MOD UI)
    const toT = (v) => span === 0 ? 0 : c.log ? Math.log(v / c.min) / Math.log(c.max / c.min) : (v - c.min) / span;
    const fromT = (t) => {
      t = clamp01(t);
      let v = c.log ? c.min * Math.pow(c.max / c.min, t) : c.min + t * span;
      if (c.integer) v = Math.round(v);
      return Math.min(c.max, Math.max(c.min, v));
    };

    function draw() {
      const t = clamp01(toT(c.value));
      const ang = ARC_START + t * (ARC_END - ARC_START);
      fill.setAttribute("d", t > 0 ? arcPath(cx, cy, r, ARC_START, ang) : "");
      const [x1, y1] = polar(cx, cy, 14, ang), [x2, y2] = polar(cx, cy, r - 6, ang);
      ptr.setAttribute("x1", x1); ptr.setAttribute("y1", y1);
      ptr.setAttribute("x2", x2); ptr.setAttribute("y2", y2);
      el.querySelector(".kval").textContent = fmtUnit(c);
    }

    const emit = (v) => c.send ? c.send(v) : effectParamSet(slot.label, c.symbol, v);     // patch parameters send patch_set instead of param_set
    let lastSentAt = 0;
    function setValue(v, force = false) {
      c.value = c.integer ? Math.round(Math.min(c.max, Math.max(c.min, v))) : Math.min(c.max, Math.max(c.min, v));
      draw();
      const now = Date.now();
      if (!force && now - lastSentAt < SEND_THROTTLE_MS) return;
      lastSentAt = now;
      emit(c.value);
    }

    // vertical drag: 200px = full range; Shift = fine.
    // Like MOD's own knobs, a touch on the knob FACE is taken by the knob at once (no hold delay, the page does not
    // scroll under it). Touches on the label / value text and in the gaps between knobs still scroll the page.
    let startY = 0, startVal = 0, dragging = false, pid = 0, lastY = 0;
    const engage = () => {
      dragging = true; startY = lastY; startVal = c.value; st.dragging = key;
      el.classList.add("active");
      try { el.setPointerCapture(pid); } catch (e) {}
    };
    el.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch" && !e.target.closest("svg")) return;      // text / gaps: let the page scroll
      pid = e.pointerId; lastY = e.clientY;
      engage();
    });
    el.addEventListener("pointermove", (e) => {
      lastY = e.clientY;
      if (!dragging) return;
      const scale = e.shiftKey ? 0.1 : 1;
      setValue(fromT(toT(startVal) + ((startY - e.clientY) / 200) * scale));
    });
    // the face has touch-action:none, so the browser does not scroll; this also covers older engines
    el.addEventListener("touchmove", (e) => { if (dragging && e.cancelable) e.preventDefault(); }, { passive: false });
    let lastTap = 0;
    const end = () => {
      if (dragging) {
        if (Math.abs(lastY - startY) < 4) {            // a tap: two quick taps reset to the default (when the plugin has one)
          const now = Date.now();
          if (hasDef(c) && now - lastTap < 400) { lastTap = 0; setValue(c.def, true); }
          else lastTap = now;
        } else lastTap = 0;
        emit(c.value);   // final value
      }
      dragging = false; st.dragging = null;
      el.classList.remove("active");
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);

    c.redraw = draw;           // lets WS echoes update the knob in place
    editValue(el.querySelector(".kval"), c, (v) => setValue(v, true));
    draw();
    return el;
  }

  // ---------- output indicators ----------

  function nearestPoint(o) {
    let best = null, d = Infinity;
    for (const pt of o.points) { const dd = Math.abs(pt.value - o.value); if (dd < d) { d = dd; best = pt; } }
    return best;
  }
  function fmtOutput(o) {
    if (o.enumeration && o.points.length) { const pt = nearestPoint(o); return pt ? pt.label : String(o.value); }
    const exact = o.points.find((pt) => pt.value === o.value);       // e.g. "no signal", "accurate", "+-0"
    if (exact) return exact.label;
    return fmtUnit(o);
  }

  function makeMeter(o) {
    const el = document.createElement("div");
    el.className = "meter";
    el.innerHTML = '<div class="mname"></div><div class="mbar"><i></i></div><div class="mval"></div>';
    el.querySelector(".mname").textContent = o.name;
    const fill = el.querySelector("i"), val = el.querySelector(".mval");
    const span = o.max - o.min, bipolar = o.min < 0 && o.max > 0;     // e.g. cents, CV: fill from the centre
    if (bipolar) el.classList.add("bipolar");
    const pos = (v) => span > 0 ? Math.min(1, Math.max(0, (v - o.min) / span)) : 0;
    const zero = bipolar ? pos(0) : 0;
    if (bipolar) el.querySelector(".mbar").style.setProperty("--zero", (zero * 100).toFixed(1) + "%");
    // peak-hold tick for level-like (non-bipolar) meters: holds ~1s, then falls back
    const peak = document.createElement("b");
    if (!bipolar && !(o.enumeration || o.integer)) el.querySelector(".mbar").appendChild(peak);
    let peakT = 0, peakAt = 0;
    const isDb = o.unit === "dB";
    o.redraw = () => {
      const t = pos(o.value), now = performance.now();
      fill.style.left = (Math.min(zero, t) * 100).toFixed(1) + "%";
      fill.style.width = (Math.abs(t - zero) * 100).toFixed(1) + "%";
      if (isDb && !bipolar) fill.style.background = t > 0.9 ? "#ef4444" : t > 0.75 ? "#e0a02a" : "var(--accent)";
      if (peak.parentNode) {
        if (t >= peakT || now - peakAt > 1000) { peakT = Math.max(t, now - peakAt > 1000 ? t : peakT); peakAt = now; }
        peak.style.left = (peakT * 100).toFixed(1) + "%";
      }
      val.textContent = fmtOutput(o);
    };
    o.redraw();
    return el;
  }

  // Output ports are rendered purely from their LV2 metadata (range, units, scale points); there are
  // deliberately no per-plugin widgets. Plugin-specific GUIs are the job of modgui, not of this client.
  function makeOutputs(slot) {
    if (!slot.outputs.size) return null;
    const box = document.createElement("div");
    box.className = "outs";
    for (const o of slot.outputs.values()) box.appendChild(makeMeter(o));
    return box;
  }

  function ctlShell(c, wide) {
    const el = document.createElement("div");
    el.className = "ctl" + (wide ? " wide" : "");
    el.innerHTML = '<div class="kval"></div><div class="area"></div><div class="kname"></div>';
    el.querySelector(".kname").textContent = c.name;
    return el;
  }

  // on/off switch (properties: toggled)
  function makeToggle(slot, c) {
    const el = ctlShell(c, false), b = document.createElement("button");
    b.className = "tgl";
    el.querySelector(".area").appendChild(b);
    const draw = () => { const on = c.value > c.min; b.classList.toggle("on", on); el.querySelector(".kval").textContent = on ? "ON" : "OFF"; };
    b.addEventListener("click", () => { c.value = c.value > c.min ? c.min : c.max; draw(); effectParamSet(slot.label, c.symbol, c.value); });
    c.redraw = draw; draw();
    return el;
  }

  // momentary button (properties: trigger): max while pressed, min on release
  function makeTrigger(slot, c) {
    const el = ctlShell(c, false), b = document.createElement("button");
    b.className = "trg";
    el.querySelector(".area").appendChild(b);
    const set = (v) => { c.value = v; effectParamSet(slot.label, c.symbol, v); };
    b.addEventListener("pointerdown", () => set(c.max));
    for (const ev of ["pointerup", "pointercancel", "pointerleave"]) b.addEventListener(ev, () => { if (c.value !== c.min) set(c.min); });
    c.redraw = () => {};
    return el;
  }

  // choice list (properties: enumeration / scalePoints)
  function makeEnum(slot, c) {
    const el = ctlShell(c, true), sel = document.createElement("select");
    sel.className = "sel";
    for (const pt of c.points) {
      const o = document.createElement("option");
      o.value = String(pt.value); o.textContent = pt.label;
      sel.appendChild(o);
    }
    el.querySelector(".area").appendChild(sel);
    const draw = () => {
      let best = c.points[0], d = Infinity;                 // nearest scale point to the current value
      for (const pt of c.points) { const dd = Math.abs(pt.value - c.value); if (dd < d) { d = dd; best = pt; } }
      sel.value = String(best.value);
    };
    sel.addEventListener("change", () => { c.value = Number(sel.value); effectParamSet(slot.label, c.symbol, c.value); });
    c.redraw = draw; draw();
    return el;
  }

  function makeControl(slot, c) {
    switch (c.kind) {
      case "toggle": return makeToggle(slot, c);
      case "trigger": return makeTrigger(slot, c);
      case "enum": return makeEnum(slot, c);
      default: return st.sliders ? makeSlider(slot, c) : makeKnob(slot, c);
    }
  }
  // a horizontal slider instead of a knob (same value mapping: log ports are log-scaled, integers are rounded)
  function makeSlider(slot, c) {
    const key = `${slot.label}/${c.symbol}`, direct = c.integer && !c.log && c.max > c.min, N = direct ? Math.round(c.max - c.min) : 1000;   // integers: one step per value, so the thumb snaps ("ticks")
    const el = document.createElement("div"); el.className = "slide";
    el.innerHTML = '<div class="sname"></div><div class="sval"></div><input type="range" min="0" max="' + N + '" step="1">';
    el.querySelector(".sname").textContent = c.name;
    const inp = el.querySelector("input"), sval = el.querySelector(".sval"), span = c.max - c.min;
    const clamp01 = (t) => Math.min(1, Math.max(0, t));
    const toT = (v) => span === 0 ? 0 : c.log ? Math.log(v / c.min) / Math.log(c.max / c.min) : (v - c.min) / span;
    const fromT = (t) => { t = clamp01(t); let v = c.log ? c.min * Math.pow(c.max / c.min, t) : c.min + t * span; if (c.integer) v = Math.round(v); return Math.min(c.max, Math.max(c.min, v)); };
    const emit = (v) => c.send ? c.send(v) : effectParamSet(slot.label, c.symbol, v);
    const pos = () => direct ? Math.round(c.value - c.min) : Math.round(clamp01(toT(c.value)) * N), val = () => direct ? c.min + Number(inp.value) : fromT(inp.value / N);
    const draw = () => { inp.value = pos(); sval.textContent = fmtUnit(c); };
    let last = 0;
    inp.addEventListener("pointerdown", () => { st.dragging = key; });
    inp.addEventListener("input", () => {
      st.dragging = key; c.value = val(); sval.textContent = fmtUnit(c);
      const now = Date.now(); if (now - last < SEND_THROTTLE_MS) return; last = now; emit(c.value);
    });
    inp.addEventListener("change", () => { emit(c.value); st.dragging = null; });
    c.redraw = draw; draw();
    const setTo = (v) => { c.value = v; draw(); emit(c.value); };
    editValue(sval, c, setTo);
    if (hasDef(c)) el.querySelector(".sname").addEventListener("dblclick", () => setTo(c.def));     // double-tap the name = default
    return el;
  }

  // a writable patch parameter that is not a file: a text area, a number or a switch; sent as patch_set
  function makeProp(slot, pr) {
    const row = document.createElement("div"); row.className = "proprow";
    const lbl = document.createElement("div"); lbl.className = "fl"; lbl.textContent = pr.name; row.appendChild(lbl);
    const send = (v) => { pr.value = v; if (!slot.demo) wsSend(`patch_set /graph/${slot.label} ${pr.uri} ${pr.tchar} ${v}`); (slot.patchValues ||= new Map()).set(pr.uri, [pr.tchar, String(v)]); };
    let el;
    if (pr.kind === "text") {
      el = document.createElement("textarea"); el.rows = 4; el.spellcheck = false;
      let t = 0; el.addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => send(el.value), 400); });
      el.addEventListener("blur", () => { clearTimeout(t); if (el.value !== pr.value) send(el.value); });
      pr.sync = () => { if (document.activeElement !== el) el.value = pr.value; };
    } else if (pr.kind === "bool") {
      el = document.createElement("input"); el.type = "checkbox";
      el.addEventListener("change", () => send(el.checked ? 1 : 0));
      pr.sync = () => { el.checked = Number(pr.value) > 0 || pr.value === "true"; };
    } else {                                                                          // numbers are knobs, like the ordinary controls
      const c = { symbol: pr.uri, name: pr.name, min: Number(pr.min), max: Number(pr.max), value: Number(pr.value), integer: pr.kind === "int", unit: pr.unit, send };
      if (!(c.max > c.min)) { c.min = 0; c.max = Math.max(1, c.value * 2); }
      const knob = st.sliders ? makeSlider(slot, c) : makeKnob(slot, c);
      pr.sync = () => { if (st.dragging !== `${slot.label}/${pr.uri}`) { c.value = Number(pr.value); c.redraw(); } };
      return knob;
    }
    pr.sync(); row.appendChild(el);
    return row;
  }

  function buildParams(slot) {
    const box = document.createElement("div");
    box.className = "params";
    if (!st.meta.has(slot.uri)) { box.innerHTML = '<div class="empty">Loading parameters…</div>'; return box; }
    if (slot.controls.size === 0 && slot.files.size === 0 && slot.outputs.size === 0 && !(slot.props && slot.props.size)) { box.innerHTML = '<div class="empty">No controllable parameters</div>'; return box; }
    const outs = makeOutputs(slot);
    if (outs) box.appendChild(outs);
    if (slot.props && slot.props.size) {
      const pl = document.createElement("div");
      pl.className = "props";
      const kn = document.createElement("div"); kn.className = "knobs" + (st.sliders ? " sl" : "");
      for (const pr of slot.props.values()) { const e = makeProp(slot, pr); (pr.kind === "int" || pr.kind === "float" ? kn : pl).appendChild(e); }
      if (pl.children.length) box.appendChild(pl);
      if (kn.children.length) box.appendChild(kn);
    }
    if (slot.files.size) {
      const fl = document.createElement("div");
      fl.className = "files";
      for (const f of slot.files.values()) {
        const row = document.createElement("div");
        row.className = "filerow";
        row.innerHTML = '<div class="fi"><div class="fl"></div><div class="fv"></div></div><button>Choose…</button>';
        row.querySelector(".fl").textContent = f.name;
        const fv = row.querySelector(".fv");
        fv.textContent = f.value ? f.value.split("/").pop() : "none chosen";
        if (!f.value) fv.classList.add("none");
        row.querySelector("button").addEventListener("click", () => openFilePicker(slot, f));
        fl.appendChild(row);
      }
      box.appendChild(fl);
    }
    if (slot.controls.size) {
      const all = [...slot.controls.values()];
      const panel = all.filter((c) => c.inPanel);
      const showAll = st.allParams.has(slot.uri) || panel.length === 0;       // no panel info -> show everything
      // sorted by kind so rows never mix cells of different heights: knobs (or sliders), then switches / buttons, then lists (full width);
      // port groups declared by the plugin (few do) become sections
      const list = showAll ? all : panel, groups = new Map();
      for (const c of list) { const k = c.group || ""; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(c); }
      const named = [...groups.keys()].some((k) => k);
      for (const [name, items] of groups) {
        if (named && name) { const h = document.createElement("div"); h.className = "grp"; h.textContent = name; box.appendChild(h); }
        const part = (cls, pick) => {
          const sel = items.filter(pick); if (!sel.length) return;
          const g = document.createElement("div"); g.className = cls;
          for (const c of sel) g.appendChild(makeControl(slot, c));
          box.appendChild(g);
        };
        part("knobs" + (st.sliders ? " sl" : ""), (c) => c.kind === "knob");
        const compact = (c) => c.kind === "enum" && c.points.every((pt) => String(pt.label).length <= 8);     // a short list (".wav") shares the row with the switches
        part("knobs sw", (c) => c.kind === "toggle" || c.kind === "trigger" || compact(c));
        part("enums", (c) => c.kind === "enum" && !compact(c));
      }
      const extra = all.length - panel.length;
      if (extra > 0 && panel.length > 0) {                                   // the MOD panel hides some parameters
        const more = document.createElement("button");
        more.className = "more-params";
        more.textContent = showAll ? "Main parameters only" : `All parameters (+${extra})`;
        more.addEventListener("click", () => {
          if (st.allParams.has(slot.uri)) st.allParams.delete(slot.uri); else st.allParams.add(slot.uri);
          prefSave("allParams", [...st.allParams]);
          scheduleRender();
        });
        box.appendChild(more);
      }
    }
    return box;
  }

  // ---------- file chooser (GET /files/list, POST /files/upload/, then patch_set) ----------
  // the dirs MOD knows how to list (webserver.FilesList); other fileTypes are skipped
  const KNOWN_FILETYPES = ["audioloop","audiorecording","audiosample","audiotrack","cabsim","h2drumkit","ir",
                           "midiclip","midisong","sf2","sfz","aidadspmodel","nammodel","easyspinprog"];
  const fpick = $("filepick"), fpList = $("fp-list"), fpSearch = $("fp-search");
  let fpTarget = null, fpFiles = [];

  function knownTypes(f) { return f.fileTypes.filter((t) => KNOWN_FILETYPES.includes(t)); }

  async function loadFiles() {
    const types = knownTypes(fpTarget.f);
    if (!types.length) { fpFiles = []; return; }
    try { fpFiles = (await apiGet("/files/list", { types: types.join(",") })).files || []; }
    catch (e) { log(`files/list: ${e.message}`); fpFiles = []; }
  }
  function renderFiles() {
    const q = fpSearch.value.trim().toLowerCase();
    fpList.innerHTML = "";
    const items = fpFiles.filter((x) => !q || `${x.dirname} ${x.basename}`.toLowerCase().includes(q));
    if (!items.length) { fpList.innerHTML = '<div class="empty">No files. Press “Upload”</div>'; return; }
    for (const x of items) {
      const row = document.createElement("div");
      row.className = "pk-item";
      row.innerHTML = '<div><div class="pk-name"></div><div class="pk-sub"></div></div>';
      row.querySelector(".pk-name").textContent = x.basename;
      row.querySelector(".pk-sub").textContent = x.dirname || "";
      if (x.fullname === fpTarget.f.value) row.style.outline = "2px solid var(--accent)";
      row.addEventListener("click", () => chooseFile(x.fullname));
      fpList.appendChild(row);
    }
  }
  async function openFilePicker(slot, f) {
    fpTarget = { slot, f };
    fpSearch.value = "";
    fpick.classList.add("show");
    fpList.innerHTML = '<div class="empty">Loading…</div>';
    await loadFiles();
    renderFiles();
  }
  function closeFilePicker() { fpick.classList.remove("show"); fpTarget = null; }
  function chooseFile(path) {
    const { slot, f } = fpTarget;
    f.value = path; slot.fileValues.set(f.uri, path);      // optimistic; MOD echoes patch_set
    effectPatchSet(slot.label, f.uri, path);
    log(`patch_set ${slot.label} ${path.split("/").pop()}`);
    closeFilePicker();
    scheduleRender();
  }
  async function uploadFile(file) {
    const types = knownTypes(fpTarget.f);
    const ext = (file.name.match(/\.[^.]+$/) || [""])[0].toLowerCase();
    const byExt = { ".nam": "nammodel", ".aidax": "aidadspmodel", ".sf2": "sf2", ".sfz": "sfz" };
    const filetype = byExt[ext] && types.includes(byExt[ext]) ? byExt[ext] : types[0];
    if (!filetype) { log("no known file type for this parameter"); return; }
    try {
      const r = await fetch(`${st.base}/files/upload/`, {
        method: "POST", body: file,
        headers: { "X-Upload-Config": encodeURIComponent(JSON.stringify({ filename: file.name, filetype })) },
      });
      const j = await r.json();
      log(`upload ${file.name}: ok=${j.ok} -> ${j.result ? j.result.basename : "?"}`);
      if (j.ok && j.result) { await loadFiles(); renderFiles(); }
    } catch (e) { log(`upload failed: ${e.message}`); }
  }
  $("fp-upload").addEventListener("click", () => $("fp-input").click());
  $("fp-input").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f && fpTarget) uploadFile(f); });
  $("fp-close").addEventListener("click", closeFilePicker);
  fpSearch.addEventListener("input", renderFiles);

  // ---------- add plugin ----------
  // Label and coordinates follow Rack._generate_label / GridLayoutManager.get_insertion_coords
  // (append to the end of the chain: right of the last slot, same row).
  const BASE_X = 150, BASE_Y = 100, X_STEP = 500, X_MIN_SPACING = 70;

  function labelFromUri(uri) {                       // PluginSlot._label_from_uri
    const path = uri.split("#")[0].replace(/\/+$/, "");
    return path.split("/").pop().replace(/[# -]/g, "_");
  }
  function newLabel(uri) {                           // Rack._generate_label
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let uid = "";
    for (let i = 0; i < 8; i++) uid += alphabet[Math.floor(Math.random() * alphabet.length)];
    return `${labelFromUri(uri)}_${uid}`;
  }
  function appendCoords() {
    const list = orderedSlots();
    if (list.length === 0) return [BASE_X, BASE_Y];
    const last = list[list.length - 1];
    return [last.x + X_STEP + X_MIN_SPACING, last.y];
  }

  const waitSlot = async (label, ms = 4000) => {
    for (let t0 = Date.now(); Date.now() - t0 < ms; ) { if (st.slots.has(label)) return st.slots.get(label); await new Promise((r) => setTimeout(r, 80)); }
    return null;
  };
  // put the freshly added slot next to `anchor` (positions are swapped among the existing ones)
  async function placeNear(label, anchorLabel, where) {
    if (!(await waitSlot(label))) return false;
    const list = orderedSlots();
    const from = list.findIndex((s) => s.label === label), a = list.findIndex((s) => s.label === anchorLabel);
    if (from < 0 || a < 0) return true;
    reorderSlots(list, from, where === "before" ? a : a + 1);
    return true;
  }
  async function addPlugin(uri) {
    const label = newLabel(uri);
    const [x, y] = appendCoords();
    const target = st.pickTarget;
    closePicker();
    try {
      const res = await effectAdd(label, uri, x, y);
      if (target && res && res.valid !== false) {
        const ok = await placeNear(label, target.label, target.where === "before" ? "before" : "after");
        if (ok && target.where === "replace") { await effectRemove(target.label); log(`replace ${target.label} -> ${label}`); }
      }
      log(`add ${label}: valid=${res && res.valid} ${res && res.name ? res.name : ""}`);   // MOD then broadcasts `add` over WS
      // safety net: if the `add` event never arrived, resync by reconnecting (MOD replays all plugins)
      setTimeout(() => {
        if (res && res.valid !== false && !st.slots.has(label)) { log(`add ${label}: no event received, resyncing`); connect(); }
      }, 1500);
    } catch (e) { log(`add ${label} failed: ${e.message}`); }
  }

  const picker = $("picker"), pkList = $("pk-list"), pkSearch = $("pk-search");
  function catText(e) { return Array.isArray(e.category) ? e.category.join(", ") : (e.category || ""); }

  function renderPicker() {
    const q = pkSearch.value.trim().toLowerCase();
    pkList.innerHTML = "";
    if (!st.catalog) { pkList.innerHTML = '<div class="empty">Loading…</div>'; return; }
    const items = st.catalog
      .filter(e => !q || `${e.name} ${e.brand} ${catText(e)}`.toLowerCase().includes(q))
      .sort((a, b) => {
        const oa = st.allowed && !st.allowed.has(a.uri), ob = st.allowed && !st.allowed.has(b.uri);   // allowed ones first
        return (oa - ob) || a.name.localeCompare(b.name);
      });
    if (items.length === 0) { pkList.innerHTML = '<div class="empty">Nothing found</div>'; return; }
    for (const e of items) {
      const row = document.createElement("div");
      row.className = "pk-item";
      row.innerHTML = '<img loading="lazy" alt=""><div><div class="pk-name"></div><div class="pk-sub"></div></div>';
      row.querySelector("img").src = effectImageUrl(e.uri);
      row.querySelector("img").onerror = (ev) => { ev.target.style.visibility = "hidden"; };
      row.querySelector(".pk-name").textContent = e.name;
      row.querySelector(".pk-sub").textContent = [e.brand, catText(e)].filter(Boolean).join(" · ");
      if (st.allowed && !st.allowed.has(e.uri)) {            // the router would drop it right after adding
        row.classList.add("off");
        row.title = "Not in the router whitelist";
        row.insertAdjacentHTML("beforeend", '<span class="pk-tag">not whitelisted</span>');
      } else row.addEventListener("click", () => addPlugin(e.uri));
      pkList.appendChild(row);
    }
  }
  async function openPicker(target) {
    picker.classList.add("show");
    st.pickTarget = target && target.label ? target : null;
    pkSearch.value = "";
    renderPicker();
    if (!st.catalog) {
      try { st.catalog = await effectList(); }
      catch (e) { log(`effect/list: ${e.message}`); st.catalog = []; }
      renderPicker();
    }
    pkSearch.focus();
  }
  function closePicker() { picker.classList.remove("show"); st.pickTarget = null; }

  $("add").addEventListener("click", () => openPicker(null));

  // ---------- slot action menu (long press on a header) ----------
  let presetsFor = null;
  const ctx = $("ctxmenu"), ctxSheet = $("ctxsheet");
  const closeSlotMenu = () => { ctx.classList.remove("show"); presetsFor = null; };
  function openSlotMenu(slot) {
    ctxSheet.innerHTML = "";
    const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = slot.name || slot.label; ctxSheet.appendChild(ttl);
    const item = (text, fn, cls, parent = ctxSheet) => {
      const b = document.createElement("button"); b.textContent = text; if (cls) b.className = cls;
      b.addEventListener("click", () => { closeSlotMenu(); fn(); }); parent.appendChild(b);
    };
    const pair = document.createElement("div"); pair.className = "pair"; ctxSheet.appendChild(pair);        // "before" and "after" share one row
    item("↑ Add before", () => openPicker({ label: slot.label, where: "before" }), "", pair);
    item("↓ Add after", () => openPicker({ label: slot.label, where: "after" }), "", pair);
    const rv = document.createElement("div"); rv.className = "pair"; ctxSheet.appendChild(rv);                 // Replace and the view switch share one row
    item("⇄ Replace", () => openPicker({ label: slot.label, where: "replace" }), "", rv);
    if (hasModgui(slot)) {
      const mod = wantsModSkin(slot);
      item(mod ? "☰ Standard view" : "🎛 MOD view", () => {
        st.skin.set(slot.uri, mod ? "generic" : "mod"); prefSave("skin", [...st.skin]); scheduleRender();
      }, "", rv);
    }
    item("💾 Presets", () => openPresets(slot));
    const del = document.createElement("div"); del.className = "pair"; ctxSheet.appendChild(del);              // Delete next to Clear all
    item("🗑 Delete", () => removeSlot(slot), "danger", del);
    item("🗑 Clear all", clearAll, "danger", del);
    item("✕ Cancel", () => {}, "cancel");
    ctx.classList.add("show");
  }
  // ---------- plugin presets (sheet): load / save as new / overwrite / delete, the same endpoints as the official UI ----------
  let presetList = [];
  async function openPresets(slot) {
    presetsFor = slot.label; presetList = [];
    renderPresets();
    ctx.classList.add("show");
    try { presetList = (await effectGet(slot.uri)).presets || []; } catch (e) { log(`presets: ${e.message || e}`); }
    renderPresets();
  }
  function renderPresets() {
    const slot = st.slots.get(presetsFor); if (!slot) return closeSlotMenu();
    ctxSheet.innerHTML = "";
    const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
    ctxSheet.appendChild(mk("div", "ttl", `${slot.name || slot.label} - presets`));
    const list = mk("div", "plist"); ctxSheet.appendChild(list);
    const valid = presetList.filter((p) => p.valid !== false);
    if (!valid.length) list.appendChild(mk("div", "ttl", "No presets"));
    const run = async (what, params) => {
      try {
        const r = await presetCall(what, slot.label, params);
        if (r === false || (r && r.ok === false)) log(`preset ${what}: refused`);
        else if ((what === "save_new" || what === "save_replace") && r && r.uri) slot.preset = r.uri;     // like the official UI: the saved preset becomes the current one (its uri can change)
        else if (what === "delete") slot.preset = "";
      }
      catch (e) { log(`preset ${what} failed: ${e.message || e}`); }
      try { presetList = (await effectGet(slot.uri)).presets || []; } catch (e) { /* keep the old list */ }
      renderPresets();
    };
    for (const p of valid) {
      const row = mk("div", "prow"), b = mk("button", slot.preset === p.uri ? "cur" : "", (slot.preset === p.uri ? "● " : "") + (p.label || p.uri));
      b.addEventListener("click", () => { slot.preset = p.uri; run("load", { uri: p.uri }); });
      row.appendChild(b);
      if (p.path && slot.preset === p.uri) {              // MOD only overwrites / deletes the user preset that is currently loaded (like its own UI)
        const sv = mk("button", "ic", "💾"), rm = mk("button", "ic danger", "🗑");
        sv.title = "Overwrite with the current values"; rm.title = "Delete";
        sv.addEventListener("click", () => { if (confirm(`Overwrite "${p.label}" with the current values?`)) run("save_replace", { uri: p.uri, bundle: p.path, name: p.label }); });
        rm.addEventListener("click", () => { if (confirm(`Delete preset "${p.label}"?`)) run("delete", { uri: p.uri, bundle: p.path }); });
        row.appendChild(sv); row.appendChild(rm);
      }
      list.appendChild(row);
    }
    const nw = mk("button", "", "＋ Save current as new…");
    nw.addEventListener("click", () => { const name = (prompt("Preset name") || "").trim(); if (name) run("save_new", { name }); });
    ctxSheet.appendChild(nw);
    const cl = mk("button", "cancel", "✕ Close"); cl.addEventListener("click", () => { presetsFor = null; closeSlotMenu(); }); ctxSheet.appendChild(cl);
  }
  // ---------- transport sheet (tap the BPM chip): play / stop, tempo, time signature - the same commands as the official UI ----------
  const TR = { bpm: [20, 280], bpb: [1, 16] };
  let trEls = null;
  function syncTransportSheet() {                                                  // MOD does not echo transport changes back to the sender, so the chip is updated here
    const t = st.transport; if (!t) return;
    $("s-bpm").textContent = `${t.rolling ? "▶" : "■"} ${t.bpm.toFixed(1)} BPM · ${t.bpb}/4`;
    if (!trEls) return;
    trEls.play.textContent = st.transport.rolling ? "■ Stop" : "▶ Play";
    if (document.activeElement !== trEls.bpm) trEls.bpm.value = st.transport.bpm.toFixed(1);
    trEls.bpb.textContent = `${st.transport.bpb} / 4`;
  }
  function openTransport() {
    if (!st.transport) return;
    ctxSheet.innerHTML = "";
    const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
    const row = (...kids) => { const r = mk("div", "tr-row"); kids.forEach((k) => r.appendChild(k)); ctxSheet.appendChild(r); return r; };
    ctxSheet.appendChild(mk("div", "ttl", "Transport"));
    const play = mk("button", "", ""); play.addEventListener("click", () => { const r = !st.transport.rolling; st.transport.rolling = r; wsSend(`transport-rolling ${r ? 1 : 0}`); syncTransportSheet(); });
    row(play);
    const setBpm = (v) => { v = Math.min(TR.bpm[1], Math.max(TR.bpm[0], Math.round(v * 10) / 10)); if (!isFinite(v)) return; st.transport.bpm = v; wsSend(`transport-bpm ${v}`); syncTransportSheet(); };
    const bpm = mk("input", "tr-in"); bpm.type = "number"; bpm.step = "0.1"; bpm.min = TR.bpm[0]; bpm.max = TR.bpm[1]; bpm.inputMode = "decimal";
    bpm.addEventListener("change", () => setBpm(parseFloat(bpm.value)));
    const bm = mk("button", "", "−"), bp = mk("button", "", "+");
    bm.addEventListener("click", () => setBpm(st.transport.bpm - 1)); bp.addEventListener("click", () => setBpm(st.transport.bpm + 1));
    const lb = mk("span", "tr-lb", "BPM"); row(lb, bm, bpm, bp);
    const setBpb = (v) => { v = Math.min(TR.bpb[1], Math.max(TR.bpb[0], v)); st.transport.bpb = v; wsSend(`transport-bpb ${v}`); syncTransportSheet(); };
    const bpb = mk("span", "tr-val"), sm = mk("button", "", "−"), sp = mk("button", "", "+");
    sm.addEventListener("click", () => setBpb(st.transport.bpb - 1)); sp.addEventListener("click", () => setBpb(st.transport.bpb + 1));
    row(mk("span", "tr-lb", "Beats"), sm, bpb, sp);
    const cl = mk("button", "cancel", "✕ Close"); cl.addEventListener("click", closeSlotMenu); ctxSheet.appendChild(cl);
    trEls = { play, bpm, bpb }; syncTransportSheet();
    ctx.classList.add("show");
  }
  $("s-bpm").addEventListener("click", openTransport);
  ctx.addEventListener("click", (e) => { if (e.target === ctx) closeSlotMenu(); });
  $("pk-close").addEventListener("click", closePicker);
  pkSearch.addEventListener("input", renderPicker);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closePopup(); setLog(false); setGraph(false); closeSlotMenu(); closePicker(); closeFilePicker(); } });

  // ---------- views: our rack view / the official MOD UI (same origin through serve.py) ----------
  function setView(v) {
    document.body.dataset.view = v;
    document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.view === v));
    document.documentElement.style.setProperty("--hdr", document.querySelector("header").offsetHeight + "px");
    document.documentElement.style.setProperty("--ftr", document.querySelector("footer").offsetHeight + "px");
    const fr = $("mod-frame");
    if (v === "mod" && !fr.getAttribute("src")) fr.src = "/_mod/";       // loaded lazily, on first open
    try { sessionStorage.setItem("view", v); } catch (e) {}
  }
  new ResizeObserver(() => document.documentElement.style.setProperty("--ftr", document.querySelector("footer").offsetHeight + "px")).observe(document.querySelector("footer"));
  // scale of the official UI: the frame always "sees" ~MODUI_W px of width (1.0 on a desktop window, smaller on phones)
  const MODUI_W = Number(new URLSearchParams(location.search).get("modw")) || 1100;
  const fixedZoom = parseFloat(new URLSearchParams(location.search).get("modzoom"));     // ?modzoom=0.7 forces a value
  function applyModZoom() {
    const z = fixedZoom > 0.2 && fixedZoom <= 1.5 ? fixedZoom : Math.min(1, Math.max(0.35, window.innerWidth / MODUI_W));
    document.documentElement.style.setProperty("--modzoom", z.toFixed(3));
  }
  window.addEventListener("resize", applyModZoom);
  applyModZoom();
  $("tabs").addEventListener("click", (e) => { if (e.target.dataset.view) setView(e.target.dataset.view); });
  window.addEventListener("resize", () => setView(document.body.dataset.view || "rack"));

  // ---------- demo (?demo=tuner): a synthetic Instrument Tuner slot with simulated output_set events ----------
  // Uses the plugin's real /effect/get metadata and the normal event path, but never talks to MOD.
  const DEMO = new URLSearchParams(location.search).get("demo");
  if (DEMO === "tuner") {
    const URI = "http://gareus.org/oss/lv2/tuna#mod", LABEL = "Tuner_demo";
    const STRINGS = [82.41, 110.0, 146.83, 196.0, 246.94, 329.63];            // E A D G B E
    const t0 = performance.now();
    setInterval(() => {
      if (!st.slots.has(LABEL)) {
        applyEvent({ type: "add", label: LABEL, uri: URI, x: 99999, y: 99999, bypassed: false });
        const sl = st.slots.get(LABEL); if (sl) { sl.demo = true; st.open.add(LABEL); scheduleRender(); }
      }
      const t = (performance.now() - t0) / 1000, cycle = 5, i = Math.floor(t / cycle), ph = (t % cycle) / cycle;
      const target = STRINGS[i % STRINGS.length];
      const emit = (symbol, value) => applyEvent({ type: "output", label: LABEL, symbol, value });
      if (ph < 0.15) {                                                          // silence between plucks
        emit("freq_out", 0); emit("rms", -100); emit("cent", 0); emit("note", 0); emit("octave", -1); emit("accuracy", -100);
        return;
      }
      const flat = -38 * Math.pow(1 - Math.min(1, (ph - 0.15) / 0.6), 2);      // string slowly tuned up to pitch
      const cents = flat + (Math.random() - 0.5) * 3;
      const f = target * Math.pow(2, cents / 1200);
      const midi = Math.round(69 + 12 * Math.log2(target / 440));
      emit("freq_out", f); emit("cent", cents); emit("note", ((midi % 12) + 12) % 12); emit("octave", Math.floor(midi / 12) - 1);
      emit("rms", -22 - 30 * ph + (Math.random() - 0.5) * 4); emit("accuracy", Math.max(-100, Math.min(100, -Math.abs(cents) * 2)));
    }, 100);
  }

  // ---------- router link: only the whitelist for now (greys out plugins the router would drop) ----------
  (function routerLink() {
    const q = new URLSearchParams(location.search).get("router");
    const url = `ws://${q || `${location.hostname || "127.0.0.1"}:9000`}`;
    let ws;
    const open = () => {
      try { ws = new WebSocket(url); } catch (e) { return setTimeout(open, 5000); }
      ws.onopen = () => ws.send(JSON.stringify({ cmd: "config_get" }));
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.event !== "config" || !Array.isArray(m.plugins)) return;
        st.allowed = new Set(m.plugins.map((x) => x.uri));
        if (picker.classList.contains("show")) renderPicker();
      };
      ws.onclose = () => { st.allowed = null; setTimeout(open, 5000); };
      ws.onerror = () => { try { ws.close(); } catch (e) {} };
    };
    open();
  })();

  $("connect").addEventListener("click", () => {
    if (st.ws && st.ws.readyState === WebSocket.OPEN) { st.manualClose = true; st.ws.close(); } else connect();
  });
  $("host").value = location.host || `127.0.0.1:${PORT}`;
  connect();
  setView((() => { try { return sessionStorage.getItem("view"); } catch (e) { return null; } })() || "rack");
})();
