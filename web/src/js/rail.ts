// The links rail: the connections between plugins drawn in a gutter to the right of the rack cards (from the same MOD
// connect events as the graph). createRail({ st, $, getCards, orderedLabels, hasSignalPorts }) -> { scheduleRail, railRO }

import { sv } from "./svg.ts";
import { IO_NAMES, ioLabel, kindOfIO, RAIL_COL, RAIL_HUES, RAIL_LANE, buildGraph, linkPorts, makeEnds } from "../core/graph-model.ts";

export function createRail({ st, $, getCards, orderedLabels, hasSignalPorts }) {
  let railQ = 0;
  const scheduleRail = () => { if (!railQ) railQ = requestAnimationFrame(() => { railQ = 0; refreshRail(); }); };
  const railRO = new ResizeObserver(scheduleRail);
  function refreshRail() {
    const chain = $("chain"), wrap = $("chainwrap");
    let svg = $("rail"); if (!svg) { svg = sv("svg", { id: "rail" }); wrap.appendChild(svg); }
    const g = buildGraph(st, orderedLabels()), ys = new Map();
    for (const [label, c] of getCards()) if (c.el.parentNode === chain) { const h = c.el.querySelector(".head"); ys.set(label, c.el.offsetTop + (h ? h.offsetHeight / 2 : 20)); }
    const edges = g.edges.filter(([a, b]) => (ys.has(a) || IO_NAMES.has(a)) && (ys.has(b) || IO_NAMES.has(b)));
    // the gutter for the lines is made with a margin on the slots that have signal ports; the ones without (Notes) keep the full width
    const setPad = (r, t, b) => {
      chain.style.paddingTop = t; chain.style.paddingBottom = b;
      const gap = r ? parseFloat(r) - 10 : 0;
      wrap.style.setProperty("--railw", r || "0px");                                  // the rack style leaves this room outside its steel rails instead
      const rack = document.body.classList.contains("rackstyle");
      for (const c of getCards().values()) c.el.style.marginRight = !rack && gap > 0 && hasSignalPorts(c.slot) ? gap + "px" : "";
    };
    if (st.jacks) { svg.replaceChildren(); svg.style.display = "none"; setPad("", "", ""); return; }     // the Jacks view draws its own cables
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
    for (const [, c] of getCards()) if (c.el.parentNode === chain) { if (hasSignalPorts(c.slot)) sigBottom = Math.max(sigBottom, c.el.offsetTop + c.el.offsetHeight); else extras = true; }
    const botY = (i) => extras ? sigBottom + 10 + 13 * i + (T - P0t) : H0 - 8 - 13 * i;
    const baseY = (id) => IO_NAMES.has(id) ? (tops.includes(id) ? 8 + 13 * tops.indexOf(id) : botY(bots.indexOf(id))) : ys.get(id) + (T - P0t);
    // every line (a stereo pair = two lines) has its own end on each node: ends of one node are spread around its anchor
    const lines = [];
    for (const [a, b, kind] of edges) lines.push({ a, b, kind, dbl: (g.pairs.get(a + ">" + b + ">" + kind) || 1) > 1 });   // a stereo pair stays ONE unit: two tight lines on a shared translucent band
    const pc = {}; for (const l of lines) if (l.dbl) l.shade = pc[l.kind] = (pc[l.kind] ?? -1) + 1;   // the n-th pair of a kind
    const STEP = 13, PO = 3, XO = 0, HG = 9;                                        // end spacing so the dots never overlap; HG = half gap between a node's input group (above) and output group (below)
    // inputs and outputs of a node are spread separately, each group around the same anchor, so one in + one out sit on the same level;
    // lines that leave from / arrive at the very same port(s) share ONE end (a fork or a sum point) instead of getting separate ones
    const endSlots = makeEnds(lines, linkPorts(st));
    const endY = (l, side) => {                                                     // inputs sit ABOVE the anchor, outputs BELOW it (when a node has both)
      const id = side === "o" ? l.a : l.b, k = endSlots.slot(l, side), n = endSlots.count(side, id), both = endSlots.count(side === "o" ? "i" : "o", id);
      if (!both) return baseY(id) + (k - (n - 1) / 2) * STEP;
      return side === "i" ? baseY(id) - HG - (n - 1 - k) * STEP : baseY(id) + HG + k * STEP;
    };
    for (const l of lines) { l.ya = endY(l, "o"); l.yb = endY(l, "i"); l.lo = Math.min(l.ya, l.yb); l.hi = Math.max(l.ya, l.yb); }
    // lanes by interval colouring: lines whose spans overlap go to different lanes
    const ends = []; lines.sort((p, q) => p.lo - q.lo || (p.hi - p.lo) - (q.hi - q.lo));
    for (const l of lines) { let k = ends.findIndex((x) => x <= l.lo - 3); if (k < 0) k = ends.length; ends[k] = l.hi; l.lane = k; }
    const rack = document.body.classList.contains("rackstyle"), DX = rack ? -22 : 0;     // rack style: the rail is outside the steel rails, so the line ends reach back to the faceplates
    const RW = 12 + XO + RAIL_LANE * ends.length, dotX = 3;                                  // the rail sits to the RIGHT of the cards: x grows away from them
    setPad(RW + 6 + "px", T + "px", B + "px");
    const out = [];
    for (const l of lines) {
      const lx = 8 + XO + l.lane * RAIL_LANE, sy = l.yb >= l.ya ? 1 : -1, R = Math.min(6, Math.abs(l.yb - l.ya) / 2);
      const path = (o) => `M${dotX + XO + DX},${l.ya + o} H${lx + o - R} Q${lx + o},${l.ya + o} ${lx + o},${l.ya + o + sy * R} V${l.yb + o - sy * R} Q${lx + o},${l.yb + o} ${lx + o - R},${l.yb + o} H${dotX + DX}`;
      for (const o of l.dbl ? [-PO, PO] : [0]) {
        const col = l.dbl ? `hsl(${RAIL_HUES[l.kind][l.shade % 5]} 100% ${l.shade % 2 ? 62 : 74}%)` : RAIL_COL[l.kind];
        out.push(sv("path", { d: path(o), fill: "none", stroke: col, "stroke-width": 1.8 }));
        out.push(sv("path", { d: l.dbl ? "M-2.5,-3 L2.5,-3 L0,3 z" : "M-4,-4 L4,-4 L0,5 z", fill: col, transform: `translate(${lx + o},${(l.ya + l.yb) / 2 + o}) rotate(${sy > 0 ? 0 : 180})` }));
        out.push(sv("circle", { cx: dotX + XO + DX, cy: l.ya + o, r: 2.3, fill: col }), sv("circle", { cx: dotX + DX, cy: l.yb + o, r: 2.3, fill: col }));
      }
    }
    for (const id of [...tops, ...bots]) { const t = sv("text", { x: dotX + DX - 6, y: baseY(id) + 3, fill: RAIL_COL[kindOfIO(id)], "text-anchor": "end" }); t.textContent = ioLabel(id); out.push(t); }
    svg.setAttribute("width", RW + 6); svg.setAttribute("height", H0);
    svg.replaceChildren(...out);
  }

  return { scheduleRail, railRO };
}
