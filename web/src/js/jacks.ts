// The Jacks view's plates (docs/jacks-plan.md, J2): every plugin card gets its IN jacks above the head and its OUT jacks below, and the two hardware
// plates ("Audio in" first, "Audio out" last) join the rack. The data is core/jacks-model.ts; this only keeps the DOM in step with it.
// Cables are drawn by J3. createJacks({ st, getCards, displaySlots }) -> { schedule, sync, hwTop, hwBottom }
import { buildJacks, type Jack, type JackKind, type Plate } from "../core/jacks-model.ts";

export const JACK_COLORS = ["#e5484d", "#f5a524", "#3ec46d", "#3b9eff", "#a371f7", "#f472b6", "#2dd4bf", "#facc15"];   // audio: one per source jack
export const KIND_COLOR: Record<JackKind, string> = { audio: "#b388ff", midi: "#4fc3f7", cv: "#ffd54f" };

/** a jack's own colour once a cable ends at it: MIDI and CV by kind, audio by the source output (so a stereo pair is told apart) */
export function jackColor(kind: JackKind, plateIndex: number, outIndex: number): string {
  return kind === "audio" ? JACK_COLORS[(plateIndex * 3 + outIndex) % JACK_COLORS.length] : KIND_COLOR[kind];
}

export function createJacks({ st, getCards, displaySlots }) {
  const mkPlate = (id: string, label: string) => {
    const el = document.createElement("div");
    el.className = "jplate"; el.dataset.plate = id;
    el.innerHTML = `<div class="jrow ins"></div><div class="head"><div class="name"><div class="lbl"></div><div class="sub">hardware</div></div></div><div class="jrow outs"></div>`;
    (el.querySelector(".lbl") as HTMLElement).textContent = label;
    return el;
  };
  const hwTop = mkPlate("hw_in", "Audio in"), hwBottom = mkPlate("hw_out", "Audio out");
  let queued = 0;
  const schedule = () => { if (!queued) queued = requestAnimationFrame(() => { queued = 0; sync(); }); };

  const rowOf = (el: HTMLElement, side: "ins" | "outs", create: boolean): HTMLElement | null => {
    let row = el.querySelector(`:scope > .jrow.${side}`) as HTMLElement | null;
    if (!row && create) { row = document.createElement("div"); row.className = `jrow ${side}`; }
    return row;
  };
  const sigOf = (jacks: Jack[]) => jacks.map((j) => `${j.path}|${j.short}|${j.kind}|${j.disabled ? 1 : 0}${j.ghost ? "g" : ""}${j.links ? "u" : ""}`).join(",");

  function fill(row: HTMLElement, tag: string, jacks: Jack[], colors: Map<string, string>) {
    const sig = sigOf(jacks) + "|" + jacks.map((j) => colors.get(j.path) ?? "").join(",");
    if (row.dataset.sig === sig) return;
    row.dataset.sig = sig;
    row.hidden = jacks.length === 0;
    const items: HTMLElement[] = [];
    if (jacks.length) { const t = document.createElement("div"); t.className = "tag"; t.textContent = tag; items.push(t); }
    for (const j of jacks) {
      const e = document.createElement("div");
      e.className = `jack ${j.dir}` + (j.links ? " used" : "") + (j.disabled ? " off" : "") + (j.ghost ? " ghost" : "");
      e.dataset.path = j.path; e.dataset.kind = j.kind;
      e.title = `${j.name} (${j.kind}${j.dir === "in" ? " in" : " out"})${j.disabled ? ", switched off in the router config" : ""}`;
      const c = colors.get(j.path); if (c) e.style.setProperty("--c", c);
      const s = document.createElement("span"); s.textContent = j.short; if (j.short.length > 2) s.className = "long";
      e.appendChild(s);
      items.push(e);
    }
    row.replaceChildren(...items);
  }

  function disabledFrom(config) {
    if (!config) return null;
    return { hardware: config.hardware.disable_ports, plugins: Object.fromEntries(config.plugins.map((p) => [p.uri, p.disable_ports])) };
  }

  function sync() {
    if (!st.jacks) {
      hwTop.remove(); hwBottom.remove();
      document.querySelectorAll("#chain .jrow").forEach((r) => r.remove());
      return;
    }
    const labels = displaySlots().list.map((s) => s.label);
    const model = buildJacks(st, labels, { disabled: disabledFrom(st.routerConfig) });
    // colours: a cable's colour comes from its source output; the input it ends at takes it
    const colors = new Map<string, string>();
    const plateIndex = new Map(model.plates.map((p, i) => [p.id, i]));
    const outIndex = new Map<string, number>();
    for (const p of model.plates) p.outs.forEach((j, i) => outIndex.set(j.path, i));
    for (const c of model.cables) {
      const col = jackColor(c.kind, plateIndex.get(c.fromPlate) ?? 0, outIndex.get(c.from) ?? 0);
      colors.set(c.from, col); colors.set(c.to, col);
    }
    const cards = getCards();
    for (const p of model.plates as Plate[]) {
      const el: HTMLElement | undefined = p.id === "hw_in" ? hwTop : p.id === "hw_out" ? hwBottom : cards.get(p.id)?.el;
      if (!el) continue;
      const rin = rowOf(el, "ins", true)!, rout = rowOf(el, "outs", true)!;
      fill(rin, "IN", p.ins, colors); fill(rout, "OUT", p.outs, colors);
      if (el.firstElementChild !== rin) el.insertBefore(rin, el.firstChild);          // IN above the head, OUT at the very bottom (below the parameter panel, if any)
      if (el.lastElementChild !== rout) el.appendChild(rout);
    }
  }
  return { schedule, sync, hwTop, hwBottom };
}
