// The client state (one object, shared by every module) and the plugin model: slots and their controls built from /effect/get.

import type { State, Slot, EffectMeta } from "./types.ts";

export const ATOM_PATH = "http://lv2plug.in/ns/ext/atom#Path";

/** `prefLoad(key, default)` reads the remembered view preferences (the browser passes its localStorage reader; Node / tests use the defaults). */
export function createState(prefLoad: (key: string, dflt: any) => any = (_k, d) => d): State {
  return {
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
}

export function newSlot(label: string, uri: string, x: number, y: number, bypassed = false): Slot {
  return { label, uri, x, y, bypassed, name: label, controls: new Map(), values: new Map(), files: new Map(), fileValues: new Map(), outputs: new Map(), outputValues: new Map() };
}

// controls from /effect/get (ports.control.input, ranges.{minimum,maximum,default})
export function applyMeta(slot: Slot, data: EffectMeta, askPatch?: (uri: string) => void): void {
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
    if (!known && askPatch) askPatch(q.uri);            // ask MOD for the current value
  }
  // LV2 patch parameters holding a file (atom:Path): NAM models, cab IRs, sf2, ...
  slot.files = new Map();
  for (const q of data.parameters || []) {
    if (!q.writable || q.type !== ATOM_PATH) continue;
    slot.files.set(q.uri, { uri: q.uri, name: q.label || q.shortName || "File", fileTypes: q.fileTypes || [],
                            value: slot.fileValues.get(q.uri) || "" });
  }
}
