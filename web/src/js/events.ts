// The WS event reducer: turns MOD events into slot / edge / control state, with the in-place fast paths
// (output / param / patch / pos) that never re-render. Moved out of main.ts as it was.
// createEvents({ st, log, wsSend, effectGet, scheduleRender, touchCard, orderChanged, postSkin, updateStats, refreshGraph })
//   -> { applyEvent }
import { newSlot, applyMeta as applyMetaData } from "../core/model.ts";

export function createEvents({ st, log, wsSend, effectGet, scheduleRender, touchCard, orderChanged, postSkin, updateStats, refreshGraph }) {
  function ensureSlot(label, uri, x, y, bypassed = false) {
    const s = st.slots.get(label) || newSlot(label, uri, x, y, bypassed);
    Object.assign(s, { uri, x, y, bypassed });
    st.slots.set(label, s);
    applyMeta(s);
    return s;
  }
  // controls from /effect/get (ports.control.input, ranges.{minimum,maximum,default})
  function applyMeta(slot) {
    const data = st.meta.get(slot.uri);
    if (data) applyMetaData(slot, data, (u) => { if (!slot.demo) wsSend(`patch_get /graph/${slot.label} ${u}`); });
  }

  async function loadMeta(uri) {
    if (st.meta.has(uri)) return;
    try {
      st.meta.set(uri, await effectGet(uri));
      for (const s of st.slots.values()) if (s.uri === uri) applyMeta(s);
      scheduleRender();
    } catch (e) { log(`effect/get: ${e.message}`); }
  }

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

  return { applyEvent };
}
