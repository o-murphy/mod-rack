// The graph drawer: the real connection graph (from MOD connect events) as an SVG "snake" layout.
// createGraph({ st, $, getCards, orderedLabels, effectImageUrl, closeGraph }) -> { render }

import { sv } from "./svg.ts";
import { IO_NAMES, ioLabel, kindOfIO, RAIL_HUES, buildGraph, layoutGraph, linkPorts, makeEnds, wrap2 } from "../core/graph-model.ts";

export function createGraph({ st, $, getCards, orderedLabels, effectImageUrl, closeGraph }) {
  const GTHUMBS = new URLSearchParams(location.search).get("gthumbs") !== "0";   // plugin thumbnails instead of name blocks (?gthumbs=0 = off)
  // width / height of a card's thumbnail, 0 while it is not loaded
  const aspectOf = (id) => { const c = getCards().get(id); return c && c.img && c.img.naturalWidth ? c.img.naturalWidth / c.img.naturalHeight : 0; };
  function render() {
    if (!document.body.classList.contains("graph-open")) return;
    const box = $("graph"), g = buildGraph(st, orderedLabels());
    box.innerHTML = "";
    if (!g.any) { box.innerHTML = '<div class="empty">No connections (MOD has not reported the graph yet)</div>'; return; }
    const L = layoutGraph(g, Math.min(box.clientWidth - 24 || 360, 420), { st, labels: orderedLabels(), gthumbs: GTHUMBS, aspectOf }), { NH } = L;
    const turns = new Map();                                                       // lanes for the U-turns between two rows
    const R = 8;                                                                    // corner radius
    const arrowPaths = [];
    // line ends like in the rack rail: every end has its own place on the node's side; lines of the same port(s) share one end
    const ge = makeEnds(L.links, linkPorts(st)), GST = 13, PO = 3;
    const gOff = (lk, side) => (ge.slot(lk, side) - (ge.count(side, side === "o" ? lk.a : lk.b) - 1) / 2) * GST;   // each side of a node: its ends spread around the anchor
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
        const c0 = getCards().get(id), asp = c0 && c0.img && c0.img.naturalWidth ? c0.img.naturalWidth / c0.img.naturalHeight : 1.5;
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
        n.addEventListener("click", () => { closeGraph(); const card = getCards().get(id); if (card) card.el.scrollIntoView({ block: "start", behavior: "smooth" }); });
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
      g.loose.forEach((id) => { const s = st.slots.get(id), b = document.createElement("button"); b.textContent = (s && (s.name || s.label)) || id; b.addEventListener("click", () => { closeGraph(); const c = getCards().get(id); if (c) c.el.scrollIntoView({ block: "start", behavior: "smooth" }); }); w.appendChild(b); });
      l.appendChild(w); box.appendChild(l);
    }
  }

  return { render };
}
