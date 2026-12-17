// The Jacks view's plates (docs/jacks-plan.md, J2): every plugin card gets its IN jacks above the head and its OUT jacks below, and the two hardware
// plates ("Audio in" first, "Audio out" last) join the rack. The data is core/jacks-model.ts; this only keeps the DOM in step with it.
// J3: the cables are one SVG over the rack (#jcab), drawn from the same model. createJacks({ st, getCards, displaySlots }) -> { schedule, sync, hwTop, hwBottom }
import { sv } from "./svg.ts";
import { buildJacks, type Jack, type JackKind, type Plate } from "../core/jacks-model.ts";

export const JACK_COLORS = ["#e5484d", "#f5a524", "#3ec46d", "#3b9eff", "#a371f7", "#f472b6", "#2dd4bf", "#facc15"];   // audio: one per source jack
export const KIND_COLOR: Record<JackKind, string> = { audio: "#b388ff", midi: "#4fc3f7", cv: "#ffd54f" };

/** a jack's own colour once a cable ends at it: MIDI and CV by kind, audio by the source output (so a stereo pair is told apart) */
export function jackColor(kind: JackKind, plateIndex: number, outIndex: number): string {
  return kind === "audio" ? JACK_COLORS[(plateIndex * 3 + outIndex) % JACK_COLORS.length] : KIND_COLOR[kind];
}

export function createJacks({ st, getCards, displaySlots, apiGet = (_p: string) => Promise.resolve(null) as Promise<any> }) {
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

  // ---- editing (J5): tap an output, then an input of the same kind; tap a cable, then its x ----
  // Only when nobody else links: no router (off), or the router config says patchbay. Otherwise the router owns the cables.
  const canEdit = () => st.routerMode === "off" || st.routerConfig?.rack?.routing_mode === "patchbay";
  let armed = "";                                    // the output jack waiting for its input
  let toastEl: HTMLElement | null = null, toastT = 0;
  const toast = (msg: string) => {
    if (!toastEl) { toastEl = document.createElement("div"); toastEl.className = "jtoast"; document.body.appendChild(toastEl); }
    toastEl.textContent = msg; toastEl.classList.add("on");
    clearTimeout(toastT); toastT = window.setTimeout(() => toastEl?.classList.remove("on"), 2600);
  };
  const link = (verb: "connect" | "disconnect", a: string, b: string) =>
    apiGet(`/effect/${verb}//graph/${a},/graph/${b}`).catch((e) => toast(`${verb} failed: ${e?.message || e}`));   // the view follows MOD's echo events
  function mark() {
    const kind = armed ? (document.querySelector(`#chain .jack[data-path="${CSS.escape(armed)}"]`) as HTMLElement | null)?.dataset.kind : "";
    document.querySelectorAll<HTMLElement>("#chain .jack").forEach((j) => {
      j.classList.toggle("armed", !!armed && j.dataset.path === armed);
      j.classList.toggle("target", !!kind && j.classList.contains("in") && j.dataset.kind === kind && !j.classList.contains("off"));
    });
  }
  const disarm = () => { if (armed) { armed = ""; mark(); } };
  document.addEventListener("click", (e) => {
    if (!st.jacks) return;
    const t = e.target as HTMLElement;
    const j = t.closest?.("#chain .jack") as HTMLElement | null;
    if (!j) { if (!t.closest?.("#jcab")) { disarm(); if (selCable) { selCable = ""; schedule(); } } return; }
    if (!canEdit()) { toast("Read-only: the router owns the cables"); return; }
    const path = j.dataset.path!;
    if (j.classList.contains("out")) { armed = armed === path ? "" : path; if (armed) selCable = ""; mark(); schedule(); return; }
    if (!armed) { toast("Tap an output first"); return; }
    if (!j.classList.contains("target")) { toast("Pick an input of the same kind"); return; }
    const from = armed; disarm();
    if (st.edges.has(`${from} ${path}`)) { toast("Already connected"); return; }
    link("connect", from, path);
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { disarm(); if (selCable) { selCable = ""; schedule(); } } });

  // ---- cables (J3) ----
  let selCable = "";
  const ro = new ResizeObserver(() => schedule());
  type Pt = { x: number; y: number };
  function pathFor(o: Pt, t: Pt, fromI: number, toI: number, obstacles: { x: number; y: number; r: number }[], lane: number, chainW: number): string {
    if (toI === fromI + 1) { const dy = Math.max(26, (t.y - o.y) / 2); return `M${o.x} ${o.y} C${o.x} ${o.y + dy} ${t.x} ${t.y - dy} ${t.x} ${t.y}`; }
    if (t.y > o.y) {
      const probe = sv("path", {}) as SVGPathElement;
      const clear = (d: string) => {
        probe.setAttribute("d", d); const len = probe.getTotalLength();
        for (let k = 0; k <= 80; k++) { const q = probe.getPointAtLength(len * k / 80); if (obstacles.some((j) => Math.hypot(q.x - j.x, q.y - j.y) < j.r)) return false; }
        return true;
      };
      const dy = (t.y - o.y) / 2;
      const cands = [
        `M${o.x} ${o.y} C${o.x} ${o.y + dy} ${t.x} ${t.y - dy} ${t.x} ${t.y}`,
        `M${o.x} ${o.y} L${o.x} ${t.y - 40} C${o.x} ${t.y - 12} ${t.x} ${t.y - 28} ${t.x} ${t.y}`,
        `M${o.x} ${o.y} C${o.x} ${o.y + 28} ${t.x} ${o.y + 12} ${t.x} ${o.y + 40} L${t.x} ${t.y}`,
      ];
      const ok = cands.find(clear); if (ok) return ok;
    }
    let right = Math.max(o.x, t.x); for (const j of obstacles) right = Math.max(right, j.x + j.r);
    const gx = Math.min(right + 26 + (lane % 4) * 9, chainW - 30), dir = t.y >= o.y ? 1 : -1;
    return `M${o.x} ${o.y} C${o.x} ${o.y + 24} ${gx} ${o.y + 4} ${gx} ${o.y + 34 * dir} L${gx} ${t.y - 34} C${gx} ${t.y - 4} ${t.x} ${t.y - 24} ${t.x} ${t.y}`;
  }

  function drawCables(model, colorOf: (c: any) => string) {
    const wrap = document.getElementById("chainwrap"), chain = document.getElementById("chain");
    if (!wrap || !chain) return;
    let cab = document.getElementById("jcab") as unknown as SVGSVGElement | null;
    if (!cab) { cab = sv("svg", { id: "jcab" }) as SVGSVGElement; wrap.appendChild(cab); }
    if (st.popup) { cab.style.display = "none"; return; }
    cab.style.display = "";
    const wr = wrap.getBoundingClientRect();
    const jackEl = new Map<string, HTMLElement>(), byPlate = new Map<string, Pt[] & { r?: number }[]>();
    const plateIndex = new Map<string, number>(model.plates.map((p, i) => [p.id, i]));
    chain.querySelectorAll<HTMLElement>(".jack[data-path]").forEach((j) => jackEl.set(j.dataset.path!, j));
    const centre = (j: HTMLElement) => { const r = j.getBoundingClientRect(); return { x: r.left + r.width / 2 - wr.left, y: r.top + r.height / 2 - wr.top, h: r.height, w: r.width }; };
    const circles = (id: string) => {
      let l = byPlate.get(id);
      if (!l) {
        const p = model.plates.find((q) => q.id === id); l = [];
        for (const j of p ? [...p.ins, ...p.outs] : []) { const e = jackEl.get(j.path); if (e) { const c = centre(e); l.push({ x: c.x, y: c.y, r: c.w / 2 + 6 } as any); } }
        byPlate.set(id, l);
      }
      return l as { x: number; y: number; r: number }[];
    };
    const out: SVGElement[] = []; let lane = 0;
    const ids = new Set(model.cables.map((c) => c.from + ">" + c.to));
    if (selCable && !ids.has(selCable)) selCable = "";
    for (const c of model.cables) {
      const a = jackEl.get(c.from), b = jackEl.get(c.to); if (!a || !b) continue;
      const ca = centre(a), cb = centre(b);
      const o = { x: ca.x, y: ca.y + ca.h / 2 }, t = { x: cb.x, y: cb.y - cb.h / 2 };
      const fi = plateIndex.get(c.fromPlate) ?? 0, ti = plateIndex.get(c.toPlate) ?? 0;
      const obs: { x: number; y: number; r: number }[] = [];
      for (let p = Math.min(fi, ti) + (ti > fi ? 1 : 0); p <= Math.max(fi, ti) - (ti > fi ? 1 : 0); p++) obs.push(...circles(model.plates[p].id));
      const d = pathFor(o, t, fi, ti, obs, ti === fi + 1 ? 0 : lane++, chain.offsetWidth);
      const key = c.from + ">" + c.to;
      out.push(sv("path", { d, class: "casing" }),
        sv("path", { d, class: "cable" + (selCable === key ? " sel" : selCable ? " dim" : ""), stroke: colorOf(c) }));
      const h = sv("path", { d, class: "hit" });
      h.addEventListener("click", (e) => { e.stopPropagation(); disarm(); selCable = selCable === key ? "" : key; schedule(); });
      out.push(h);
      if (selCable === key && canEdit()) {                                           // the x in the middle of the selected cable
        const probe = sv("path", { d }) as SVGPathElement, m = probe.getPointAtLength(probe.getTotalLength() / 2);
        const g = sv("g", { class: "jdel", transform: `translate(${m.x} ${m.y})` });
        g.append(sv("circle", { r: 14 }), sv("path", { d: "M-5 -5 L5 5 M5 -5 L-5 5" }));
        g.addEventListener("click", (e) => { e.stopPropagation(); selCable = ""; link("disconnect", c.from, c.to); schedule(); });
        out.push(g);
      }
    }
    cab.setAttribute("width", String(wrap.clientWidth)); cab.setAttribute("height", String(chain.offsetHeight));
    cab.replaceChildren(...out);
  }

  function disabledFrom(config) {
    if (!config) return null;
    return { hardware: config.hardware.disable_ports, plugins: Object.fromEntries(config.plugins.map((p) => [p.uri, p.disable_ports])) };
  }

  function sync() {
    if (!st.jacks) {
      hwTop.remove(); hwBottom.remove();
      document.querySelectorAll("#chain .jrow").forEach((r) => r.remove());
      document.getElementById("jcab")?.remove(); selCable = ""; armed = "";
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
      ro.observe(el);
    }
    ro.observe(document.getElementById("chain")!);
    mark();
    drawCables(model, (c) => jackColor(c.kind, plateIndex.get(c.fromPlate) ?? 0, outIndex.get(c.from) ?? 0));
  }
  return { schedule, sync, hwTop, hwBottom };
}
