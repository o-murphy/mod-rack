// The graph state store: how MOD events change the client state (slots, hardware ports, links, control values).
// A pure reducer: no DOM, no network. It returns the *effects* the caller has to carry out (render, redraw a skin, ...),
// so the browser UI and a headless router can share it. Callbacks stored in the state (`redraw`, `sync`) are called in place.
import { newSlot, applyMeta as applyMetaData } from "./model.ts";
import { isBypassOn } from "./protocol.ts";
import type { State, Slot, WsEvent, PortKind } from "./types.ts";

/** A message for the plugin's MOD GUI skin (modgui.ts postSkin). */
export type SkinMsg = { type: "output" | "param" | "patch"; symbol?: string; uri?: string; vtype?: string; value: number | string };

export interface Effects {
  render?: boolean;                 // the list of slots changed: schedule a render
  graph?: boolean;                  // links / hardware ports changed: refresh the graph and the rail
  touch?: Slot;                     // only this card needs a refresh (no list render)
  skin?: [Slot, SkinMsg];           // forward to the slot's MOD GUI skin
  orderCheck?: boolean;             // a position changed: re-render only if the signal order changed
  loadMeta?: string;                // /effect/get for this plugin uri is needed (the caller fetches it, then calls applyMetaToSlots)
}

export interface GraphIO {
  /** ask MOD for the current value of a patch parameter (`patch_get`); not called for demo slots */
  askPatch: (slot: Slot, uri: string) => void;
}

/** Build the controls of a slot from /effect/get data, once the data is known (a no-op before). */
export function applyMeta(st: State, slot: Slot, io: GraphIO): void {
  const data = st.meta.get(slot.uri);
  if (data) applyMetaData(slot, data, (u) => { if (!slot.demo) io.askPatch(slot, u); });
}

/** The /effect/get data for `uri` has arrived: build the controls of every slot of that plugin. */
export function applyMetaToSlots(st: State, uri: string, io: GraphIO): void {
  for (const s of st.slots.values()) if (s.uri === uri) applyMeta(st, s, io);
}

export function ensureSlot(st: State, io: GraphIO, label: string, uri: string, x: number, y: number, bypassed = false): Slot {
  const s = st.slots.get(label) || newSlot(label, uri, x, y, bypassed);
  Object.assign(s, { uri, x, y, bypassed });
  st.slots.set(label, s);
  applyMeta(st, s, io);
  return s;
}

/** Apply one graph event (everything except the status events: stats / sysStats / transport / preset). */
export function reduceEvent(st: State, io: GraphIO, ev: WsEvent): Effects {
  switch (ev.type) {
    case "output": {              // high rate: update the widget in place, never re-render
      const sl = st.slots.get(ev.label);
      if (!sl) return {};
      sl.outputValues.set(ev.symbol, ev.value);
      const o = sl.outputs.get(ev.symbol);
      if (o) { o.value = ev.value; if (o.redraw) o.redraw(); }
      return { skin: [sl, { type: "output", symbol: ev.symbol, value: ev.value }] };
    }
    case "connect": st.edges.add(ev.src + " " + ev.dst); return { graph: true };
    case "disconnect": st.edges.delete(ev.src + " " + ev.dst); return { graph: true };
    case "hwPort": st.hw.set(ev.path, { kind: ev.kind as PortKind, dir: ev.dir }); return { graph: true };
    case "hwPortRemove": st.hw.delete(ev.path); return { graph: true };
    case "loadingStart":
      st.slots.clear(); st.edges.clear();
      return { render: true };
    case "add":
      if (st.mode === "multi" && !st.slots.has(ev.label) && st.saved.includes(ev.label)) st.open.add(ev.label);   // restore the remembered state (only without auto-collapse)
      ensureSlot(st, io, ev.label, ev.uri, ev.x, ev.y, ev.bypassed);
      return { loadMeta: ev.uri, render: true };
    case "remove":
      st.slots.delete(ev.label); st.open.delete(ev.label);
      for (const k of [...st.edges]) if (k.split(" ").some((p) => p.split("/")[0] === ev.label)) st.edges.delete(k);
      return { render: true };
    case "removeAll": st.slots.clear(); st.open.clear(); st.edges.clear(); return { render: true };
    case "pos": {
      const s = st.slots.get(ev.label);
      if (!s) return { render: true };
      s.x = ev.x; s.y = ev.y;
      return { orderCheck: true };
    }
    case "patch": {
      const s = st.slots.get(ev.label);
      let skin: Effects["skin"];
      if (s) { (s.patchValues ||= new Map()).set(ev.uri, [ev.vtype, ev.value]); skin = [s, { type: "patch", uri: ev.uri, vtype: ev.vtype, value: ev.value }]; }   // remembered, so a skin that loads later (e.g. Notes text) gets it in "init"
      const pr = s && s.props && s.props.get(ev.uri);                              // a plain (non-file) patch parameter, e.g. the Notes text
      if (pr) { pr.value = ev.value; if (pr.sync) pr.sync(); return { skin }; }
      if (!s || ev.vtype !== "p") return { skin, render: true };
      s.fileValues.set(ev.uri, ev.value);
      const f = s.files.get(ev.uri);
      if (f) f.value = ev.value;
      return { skin, touch: s };                                                   // only this card, no list render
    }
    case "param": {
      const s = st.slots.get(ev.label);
      if (!s) return { render: true };
      if (ev.symbol === ":bypass") { s.bypassed = isBypassOn(ev.value); return { skin: [s, { type: "param", symbol: ":bypass", value: s.bypassed ? 1 : 0 }], touch: s }; }
      s.values.set(ev.symbol, ev.value);
      const c = s.controls.get(ev.symbol);
      if (c && st.dragging !== `${ev.label}/${ev.symbol}`) { c.value = ev.value; if (c.redraw) c.redraw(); }
      return { skin: [s, { type: "param", symbol: ev.symbol, value: ev.value }] };   // knob redrawn in place, nothing else to do
    }
    default: return {};
  }
}
