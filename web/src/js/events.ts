// The WS event handler of the browser: the state changes are the pure reducer in ../core/graph.ts; this file carries out its effects
// (render, skin messages, card refresh) and fetches /effect/get. Status events go to status.ts.
// createEvents({ st, log, wsSend, effectGet, scheduleRender, touchCard, orderChanged, postSkin, updateStats, refreshGraph })
//   -> { applyEvent }
import { applyMetaToSlots, reduceEvent } from "../core/graph.ts";
import type { GraphIO } from "../core/graph.ts";

export function createEvents({ st, log, wsSend, effectGet, scheduleRender, touchCard, orderChanged, postSkin, updateStats, refreshGraph }) {
  const io: GraphIO = { askPatch: (slot, u) => wsSend(`patch_get /graph/${slot.label} ${u}`) };

  async function loadMeta(uri) {
    if (st.meta.has(uri)) return;
    try {
      st.meta.set(uri, await effectGet(uri));
      applyMetaToSlots(st, uri, io);
      scheduleRender();
    } catch (e) { log(`effect/get: ${e.message}`); }
  }

  function applyEvent(ev) {
    if (ev.type === "stats" || ev.type === "sysStats" || ev.type === "transport") { updateStats(ev); return; }
    const fx = reduceEvent(st, io, ev);
    if (fx.skin) postSkin(fx.skin[0], fx.skin[1]);
    if (fx.loadMeta) loadMeta(fx.loadMeta);
    if (fx.graph) refreshGraph();
    if (fx.touch) touchCard(fx.touch);
    if (fx.render || (fx.orderCheck && orderChanged())) scheduleRender();           // a position event re-renders only when the order changed
  }

  return { applyEvent };
}
