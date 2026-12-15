// The routing core: where the rack decides the signal order and which ports are connected. A TypeScript port of the PURE parts of
// src/mod_rack/rack.py (GridLayoutManager + RoutingManager). No DOM, no network: data in, data out.
//
// Python is the reference. tests/golden/routing.json is produced by the real Python code (tests/gen_routing_golden.py) and
// web/tests/routing.test.js checks every vector, so a difference from Python is a bug here. Keep the quirks (marked "as in Python").
//
// A slot is described like the golden vectors do: { label, x, y, size: [w, h], ports: { audio|midi|cv: { in, out } },
// join_in, join_out } (port names are plain; the graph path is "<label>/<port>"). Hardware is { audio, midi, cv, join } with full paths.

export type Kind = "audio" | "midi" | "cv";
export type RoutingMode = "linear" | "hard_bypass" | "tripple_track" | "patchbay";
export type Pair = [string, string];

export interface RSlot {
  label: string;
  x: number;
  y: number;
  size: [number, number];
  ports: Record<Kind, { in: string[]; out: string[] }>;
  join_in: boolean;
  join_out: boolean;
}
export interface HwSpec { audio: string[]; midi: string[]; cv: string[]; join: boolean }

export const GRID = { X_STEP: 500, Y_STEP: 200, X_MIN_SPACING: 70, Y_MIN_SPACING: 30, BASE_X: 150, BASE_Y: 100, Y_THRESHOLD: 200 };
const KINDS: Kind[] = ["audio", "midi", "cv"];

// strings compare by code point, like Python's `<` (NOT localeCompare)
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ---------- layout (GridLayoutManager) ----------

/** Slots grouped into rows: sort by (y, x, label); a slot joins the row while |y - y of the row's first slot| <= Y_THRESHOLD; each row by (x, label). */
export function clusteredRows<T extends { label: string; x: number; y: number }>(slots: T[]): T[][] {
  if (!slots.length) return [];
  const active = slots.slice().sort((a, b) => (a.y - b.y) || (a.x - b.x) || cmp(a.label, b.label));
  const rows: T[][] = [];
  let row = [active[0]]; rows.push(row);
  let anchor = active[0].y;
  for (let i = 1; i < active.length; i++) {
    const s = active[i];
    if (Math.abs(s.y - anchor) <= GRID.Y_THRESHOLD) row.push(s);
    else { row = [s]; rows.push(row); anchor = s.y; }
  }
  for (const r of rows) r.sort((a, b) => (a.x - b.x) || cmp(a.label, b.label));
  return rows;
}

/** The signal order of the rack (the flat list of the rows). */
export function sortSlots<T extends { label: string; x: number; y: number }>(slots: T[]): T[] {
  return clusteredRows(slots).flat();
}

/** Grid coordinates for every slot, spaced by the slot sizes. Returns label -> [x, y]. */
export function normalize(slots: RSlot[]): Record<string, [number, number]> {
  const result: Record<string, [number, number]> = {};
  let prevY = 0, prevH = 0;
  clusteredRows(slots).forEach((rowSlots, rowIdx) => {
    const yOffset = prevY + prevH;
    const y = GRID.BASE_Y + Math.max(rowIdx * GRID.Y_STEP, yOffset) + GRID.Y_MIN_SPACING;
    rowSlots.sort((a, b) => a.x - b.x);                                    // stable, as in Python
    let prevW = 0, prevX = 0;
    rowSlots.forEach((s, colIdx) => {
      const xOffset = prevX + prevW;
      const x = GRID.BASE_X + Math.max(colIdx * GRID.X_STEP, xOffset) + GRID.X_MIN_SPACING;
      result[s.label] = [x, y];
      prevX = x; prevW = s.size[0];
    });
    prevY = y;
    prevH = rowSlots.length ? Math.max(...rowSlots.map((s) => s.size[1])) : 0;
  });
  return result;
}

/** Move one slot in the order and hand the existing coordinates (in order) to the slots again. Returns label -> [x, y]. */
export function moveSlot(slots: RSlot[], from: number, to: number): Record<string, [number, number]> {
  if (!slots.length) return {};
  const ordered = sortSlots(slots);
  const template = ordered.map((s) => [s.x, s.y] as [number, number]);
  if (from < 0 || from >= ordered.length) { const r: Record<string, [number, number]> = {}; for (const s of slots) r[s.label] = [s.x, s.y]; return r; }
  to = Math.max(0, Math.min(to, ordered.length - 1));
  const moved = ordered.splice(from, 1)[0];
  ordered.splice(to, 0, moved);
  const result: Record<string, [number, number]> = {};
  ordered.forEach((s, i) => { result[s.label] = [template[i][0], template[i][1]]; });
  return result;
}

/** Where a new plugin goes: `index` = before that slot (null / past the end = after the last one). */
export function insertionCoords(slots: RSlot[], index: number | null): [number, number] {
  const ordered = sortSlots(slots), total = ordered.length;
  if (total === 0 || index === 0) return [GRID.BASE_X, GRID.BASE_Y];
  if (index === null || index >= total) {
    const last = ordered[total - 1], w = last.size && last.size[0] > 0 ? last.size[0] : GRID.X_STEP;
    return [last.x + w + GRID.X_MIN_SPACING, last.y];
  }
  const target = ordered[index];
  const nx = Math.max(GRID.BASE_X, target.x - 10);
  let ny = target.y;
  if (nx === target.x) ny -= 1;
  return [nx, ny];
}

/** Coordinates for the start of a new row (below all the existing ones). */
export function newRowCoords(slots: RSlot[]): [number, number] {
  return [GRID.BASE_X, GRID.BASE_Y + clusteredRows(slots).length * GRID.Y_STEP];
}

// ---------- connections (RoutingManager) ----------

/** Many outputs -> grouped onto the inputs, or many inputs -> grouped onto the outputs. */
export function groupedPairs(outputs: string[], inputs: string[]): Pair[] {
  const nOut = outputs.length, nIn = inputs.length, pairs: Pair[] = [];
  if (nOut >= nIn) outputs.forEach((o, i) => pairs.push([o, inputs[Math.floor(i * nIn / nOut)]]));
  else inputs.forEach((inp, i) => pairs.push([outputs[Math.floor(i * nOut / nIn)], inp]));
  return pairs;
}

/** (output, input) pairs between two slots of one signal kind. Odd <-> even counts force all-to-all (as in Python). */
export function connectionPairs(inputs: string[], outputs: string[], joinInputs: boolean, joinOutputs: boolean): Pair[] {
  if (!outputs.length || !inputs.length) return [];
  if ((outputs.length % 2) !== (inputs.length % 2)) { joinInputs = true; joinOutputs = true; }
  if (joinInputs || joinOutputs) { const all: Pair[] = []; for (const o of outputs) for (const i of inputs) all.push([o, i]); return all; }
  return groupedPairs(outputs, inputs);
}

// what RoutingManager reads of a slot: the ports of each kind (full graph paths) as the graph sees them, and the join flags
interface Node { label: string; ins: Record<Kind, string[]>; outs: Record<Kind, string[]>; joinIn: boolean; joinOut: boolean }
function pluginNode(s: RSlot): Node {
  const ins = {} as Record<Kind, string[]>, outs = {} as Record<Kind, string[]>;
  for (const k of KINDS) { ins[k] = s.ports[k].in.map((p) => `${s.label}/${p}`); outs[k] = s.ports[k].out.map((p) => `${s.label}/${p}`); }
  return { label: s.label, ins, outs, joinIn: s.join_in, joinOut: s.join_out };
}
// the capture side is a source (its ports are OUTPUTS in the graph), the playback side a sink; the join flag sits on the graph-facing side
function hwNode(h: HwSpec, source: boolean): Node {
  const ins = {} as Record<Kind, string[]>, outs = {} as Record<Kind, string[]>;
  for (const k of KINDS) { ins[k] = source ? [] : h[k]; outs[k] = source ? h[k] : []; }
  return { label: source ? "hw_in" : "hw_out", ins, outs, joinIn: source ? false : h.join, joinOut: source ? h.join : false };
}
const pairsOf = (k: Kind, src: Node, dst: Node) => connectionPairs(dst.ins[k], src.outs[k], dst.joinIn, src.joinOut);

/**
 * The connections the router wants for an ordered chain (hardware in -> slots -> hardware out), sorted; null = patchbay (no auto routing).
 * `slots` must already be in signal order (sortSlots). As in Python, "linear" is routed like "tripple_track".
 */
export function chainConnections(slots: RSlot[], hwIn: HwSpec, hwOut: HwSpec, mode: RoutingMode): Pair[] | null {
  if (mode === "patchbay") return null;
  const input = hwNode(hwIn, true), output = hwNode(hwOut, false);
  const chain = [input, ...slots.map(pluginNode), output];
  const want = new Map<string, Pair>();
  const add = (ps: Pair[]) => { for (const p of ps) want.set(p[0] + "\u0000" + p[1], p); };
  if (mode === "hard_bypass") {
    for (let i = 0; i < chain.length; i++) {
      const src = chain[i];
      for (const k of KINDS) {
        if (!src.outs[k].length) continue;
        for (let j = i + 1; j < chain.length; j++) {            // the next slot with an input of this kind; keep looking past a slot that cannot pass the signal on
          const dst = chain[j];
          if (!dst.ins[k].length) continue;
          add(pairsOf(k, src, dst));
          if (dst.outs[k].length || dst === output) break;
        }
      }
    }
  } else {                                                          // tripple_track (and linear): one chain per kind through the slots that have that kind
    for (const k of KINDS) {
      const nodes = chain.filter((n) => n.ins[k].length || n.outs[k].length);
      for (let i = 0; i < nodes.length - 1; i++) if (nodes[i].outs[k].length && nodes[i + 1].ins[k].length) add(pairsOf(k, nodes[i], nodes[i + 1]));
    }
  }
  return [...want.values()].sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
}

/** What to connect / disconnect to get from the current links ("src dst" strings, as st.edges) to the wanted ones. */
export function diffConnections(want: Pair[], current: Iterable<string>): { connect: Pair[]; disconnect: Pair[] } {
  const cur = new Set(current), wanted = new Set(want.map(([a, b]) => a + " " + b));
  return {
    connect: want.filter(([a, b]) => !cur.has(a + " " + b)),
    disconnect: [...cur].filter((e) => !wanted.has(e)).map((e) => e.split(" ") as Pair),
  };
}

/**
 * What the router does after it recomputed the chain (RoutingManager.plan_sync): the wanted links against the existing ones ("src dst" strings).
 * An empty / null `want` plans nothing, so nothing is disconnected either (as in Python). Both lists are sorted.
 */
export function planSync(want: Pair[] | null, current: Iterable<string>): { connect: Pair[]; disconnect: Pair[] } {
  if (!want || !want.length) return { connect: [], disconnect: [] };
  const d = diffConnections(want, current);
  d.disconnect.sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
  return d;
}

/** RoutingManager.plan_chain: connect / disconnect so that `current` becomes the routing of the ordered chain. */
export function planChain(slots: RSlot[], hwIn: HwSpec, hwOut: HwSpec, mode: RoutingMode, current: Iterable<string>) {
  return planSync(chainConnections(slots, hwIn, hwOut, mode), current);
}
