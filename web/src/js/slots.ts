// The slot list as the rack shows it: router order, signal-port test, display grouping.
// Moved out of main.ts as it was.
// createSlotList({ st }) -> { hasSignalPorts, orderedSlots, orderedLabels, displaySlots }
import { sortSlots } from "../core/routing.ts";

export function createSlotList({ st }) {
  // does the plugin have any audio / MIDI / CV port? (unknown until /effect/get has arrived: assume yes)
  function hasSignalPorts(slot) {
    const m = st.meta.get(slot.uri);
    if (!m || !m.ports) return true;
    return ["audio", "midi", "cv"].some((k) => ["input", "output"].some((d) => ((m.ports[k] || {})[d] || []).length > 0));
  }

  // the signal order, exactly as the router computes it (GridLayoutManager.sort_slots: rows by y within a threshold, then x, then label)
  function orderedSlots() {
    return sortSlots([...st.slots.values()]);
  }
  const orderedLabels = () => orderedSlots().map((s) => s.label);

  // what the rack shows: slots with signal ports first (router order), then the ones without any port (Notes, ...) in their own group
  function displaySlots() {
    const all = orderedSlots(), sig = all.filter(hasSignalPorts);
    return { list: [...sig, ...all.filter((x) => !hasSignalPorts(x))], nSig: sig.length };
  }
  return { hasSignalPorts, orderedSlots, orderedLabels, displaySlots };
}
