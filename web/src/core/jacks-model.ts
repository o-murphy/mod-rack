// The Jacks view's data (docs/jacks-plan.md, J0): plates (the hardware and every plugin) with their IN / OUT jacks, and the cables between jacks,
// from the connections MOD announces. Like graph-model.ts it is pure: state comes in as `st` ({ hw, slots, meta, edges }), no DOM.
//
// graph-model works at the level of nodes (one line per plugin pair); this works at the level of ports: one cable per connection,
// so the view can show which output feeds which input.
import { portKind } from "./graph-model.ts";

export type JackKind = "audio" | "midi" | "cv";
export const JACK_KINDS: readonly JackKind[] = ["audio", "midi", "cv"];

export interface Jack {
  /** "inst/symbol", or the hardware port name ("capture_1") */
  path: string;
  /** full name (the plugin's port name; "Capture_1" style for hardware, as the hardware port path reads) */
  name: string;
  /** what fits on a jack (3 characters at most): the port's own short name when it has one that short ("L", "R", "In"), else its number among the ports of that kind and
   *  side when there are several, else the kind's tag (MIDI "M", CV "CV"; a lone audio port has none: the colour says it). Hardware: the port number. */
  short: string;
  kind: JackKind;
  dir: "in" | "out";
  /** the router's config switches this port off (disable_ports): drawn dimmed */
  disabled: boolean;
  /** the port is in a connection but not in the plugin's metadata (not loaded yet): drawn as a plain jack */
  ghost: boolean;
  /** how many cables end here (an input with several is a mix) */
  links: number;
}

export interface Plate {
  /** the plugin label, or "hw_in" / "hw_out" */
  id: string;
  label: string;
  uri: string | null;
  hw: boolean;
  /** inputs then outputs, each audio, then MIDI, then CV, in port order */
  ins: Jack[];
  outs: Jack[];
}

export interface Cable {
  from: string;
  to: string;
  kind: JackKind;
  /** plate ids */
  fromPlate: string;
  toPlate: string;
  /** cables between the same two plates and kind: a stereo pair is two (index 0 / 1 of size 2); the view draws them side by side */
  group: string;
  groupIndex: number;
  groupSize: number;
  /** the two ends are of different kinds (MOD allowed it): the cable keeps the source kind */
  mixed: boolean;
}

export interface JacksModel {
  plates: Plate[];
  cables: Cable[];
  /** connections whose plugin is not in the rack (yet): not drawn */
  dangling: string[];
}

export interface JacksOptions {
  /** the router config's disable_ports: hardware port names (`hardware.disable_ports`) and, per plugin uri, port symbols (`plugins[].disable_ports`) */
  disabled?: { hardware?: Iterable<string>; plugins?: Map<string, Iterable<string>> | Record<string, string[]> } | null;
}

const KIND_ORDER = new Map<string, number>(JACK_KINDS.map((k, i) => [k, i]));

export const KIND_TAG: Record<JackKind, string> = { audio: "", midi: "M", cv: "CV" };

/** "capture_2" -> "2"; a name without a number gets the kind's tag ("midi_merger_out" -> "M") */
export function hwShort(path: string, kind: JackKind = "audio"): string {
  const m = /(\d+)$/.exec(path);
  return m ? m[1] : KIND_TAG[kind];
}

/** the label of one jack, see `Jack.short` */
export function jackShort(candidate: string, ordinal: number, count: number, kind: JackKind): string {
  const c = candidate.trim();
  if (c && c.length <= 3) return c;
  return count > 1 ? String(ordinal) : KIND_TAG[kind];
}

const natural = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });

function symbolsOf(src: Map<string, Iterable<string>> | Record<string, string[]> | undefined, uri: string): Set<string> {
  if (!src) return new Set();
  const list = src instanceof Map ? src.get(uri) : src[uri];
  return new Set(list ?? []);
}

/** `labels` = the plugin labels in rack order (the router's slot order) */
export function buildJacks(st: any, labels: string[], opts: JacksOptions = {}): JacksModel {
  const hwOff = new Set(opts.disabled?.hardware ?? []);
  const jackOf = (path: string, name: string, short: string, kind: JackKind, dir: "in" | "out", disabled: boolean, ghost = false): Jack =>
    ({ path, name, short, kind, dir, disabled, ghost, links: 0 });

  const byPath = new Map<string, { plate: Plate; jack: Jack }>();
  const add = (plate: Plate, jack: Jack) => { (jack.dir === "in" ? plate.ins : plate.outs).push(jack); byPath.set(jack.path, { plate, jack }); };

  // hardware: the capture side feeds the rack (its jacks are outputs), the playback side takes from it (inputs)
  const hwIn: Plate = { id: "hw_in", label: "Audio in", uri: null, hw: true, ins: [], outs: [] };
  const hwOut: Plate = { id: "hw_out", label: "Audio out", uri: null, hw: true, ins: [], outs: [] };
  const hwPorts = [...(st.hw as Map<string, { kind: JackKind; dir: number }>)].sort((a, b) => (KIND_ORDER.get(a[1].kind) ?? 9) - (KIND_ORDER.get(b[1].kind) ?? 9) || natural(a[0], b[0]));
  for (const [path, { kind, dir }] of hwPorts) {
    if (dir === 0) add(hwIn, jackOf(path, path, hwShort(path, kind), kind, "out", hwOff.has(path)));
    else add(hwOut, jackOf(path, path, hwShort(path, kind), kind, "in", hwOff.has(path)));
  }

  const plates: Plate[] = [hwIn];
  for (const label of labels) {
    const slot = st.slots.get(label);
    if (!slot) continue;
    const plate: Plate = { id: label, label: slot.name || label, uri: slot.uri ?? null, hw: false, ins: [], outs: [] };
    const ports = (st.meta.get(slot.uri) || {}).ports || {};
    const off = symbolsOf(opts.disabled?.plugins, slot.uri);
    for (const kind of JACK_KINDS) for (const [dir, side] of [["input", "in"], ["output", "out"]] as const) {
      const list = [...((ports[kind] || {})[dir] || [])].sort((a: any, b: any) => (a.index ?? 0) - (b.index ?? 0));
      const valid = list.filter((p: any) => p.valid !== false);
      valid.forEach((p: any, n: number) => {
        add(plate, jackOf(`${label}/${p.symbol}`, p.name || p.symbol, jackShort(p.shortName || "", n + 1, valid.length, kind), kind, side, off.has(p.symbol)));
      });
    }
    plates.push(plate);
  }
  plates.push(hwOut);

  // cables: every connection MOD announced, source (an output) first
  const cables: Cable[] = [], dangling: string[] = [];
  const plateOf = new Map(plates.map((p) => [p.id, p]));
  const ensure = (path: string, dir: "in" | "out"): { plate: Plate; jack: Jack } | null => {
    const known = byPath.get(path);
    if (known) return known;
    const hw = st.hw.get(path);
    const inst = path.split("/")[0];
    const plate = hw ? (hw.dir === 0 ? hwIn : hwOut) : plateOf.get(inst);
    if (!plate) return null;                                                      // a plugin that is not in the rack
    const sym = path.slice(inst.length + 1) || path;
    const jack = jackOf(path, sym, sym, portKind(st, path) as JackKind, dir, false, true);   // not in the metadata (yet)
    add(plate, jack);
    return { plate, jack };
  };
  const groups = new Map<string, Cable[]>();
  for (const e of st.edges as Set<string>) {
    const [src, dst] = e.split(" ");
    const a = ensure(src, "out"), b = ensure(dst, "in");
    if (!a || !b) { dangling.push(e); continue; }
    a.jack.links++; b.jack.links++;
    const group = `${a.plate.id}>${b.plate.id}>${a.jack.kind}`;
    const c: Cable = { from: src, to: dst, kind: a.jack.kind, fromPlate: a.plate.id, toPlate: b.plate.id, group, groupIndex: 0, groupSize: 1, mixed: a.jack.kind !== b.jack.kind };
    cables.push(c);
    (groups.get(group) ?? groups.set(group, []).get(group)!).push(c);
  }
  for (const list of groups.values()) list.forEach((c, i) => { c.groupIndex = i; c.groupSize = list.length; });
  return { plates, cables, dangling };
}
