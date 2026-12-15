// The parameter panel of a card (standard view): output meters (level bars with peak hold, readouts), patch parameters, files, port
// groups, the controls sorted by kind and the "All parameters" toggle. Moved out of main.ts as it was.
// createParams({ st, makeControl, makeProp, openFilePicker, scheduleRender, prefSave }) -> { buildParams }

import { fmtUnit } from "./units.ts";

export function createParams({ st, makeControl, makeProp, openFilePicker, scheduleRender, prefSave }) {
  // ---------- output indicators ----------

  function nearestPoint(o) {
    let best = null, d = Infinity;
    for (const pt of o.points) { const dd = Math.abs(pt.value - o.value); if (dd < d) { d = dd; best = pt; } }
    return best;
  }
  function fmtOutput(o) {
    if (o.enumeration && o.points.length) { const pt = nearestPoint(o); return pt ? pt.label : String(o.value); }
    const exact = o.points.find((pt) => pt.value === o.value);       // e.g. "no signal", "accurate", "+-0"
    if (exact) return exact.label;
    return fmtUnit(o);
  }

  function makeMeter(o) {
    const el = document.createElement("div");
    el.className = "meter";
    el.innerHTML = '<div class="mname"></div><div class="mbar"><i></i></div><div class="mval"></div>';
    el.querySelector(".mname").textContent = o.name;
    const fill = el.querySelector("i"), val = el.querySelector(".mval");
    const span = o.max - o.min, bipolar = o.min < 0 && o.max > 0;     // e.g. cents, CV: fill from the centre
    if (bipolar) el.classList.add("bipolar");
    const pos = (v) => span > 0 ? Math.min(1, Math.max(0, (v - o.min) / span)) : 0;
    const zero = bipolar ? pos(0) : 0;
    if (bipolar) (el.querySelector(".mbar") as HTMLElement).style.setProperty("--zero", (zero * 100).toFixed(1) + "%");
    // peak-hold tick for level-like (non-bipolar) meters: holds ~1s, then falls back
    const peak = document.createElement("b");
    if (!bipolar && !(o.enumeration || o.integer)) el.querySelector(".mbar").appendChild(peak);
    let peakT = 0, peakAt = 0;
    const isDb = o.unit === "dB";
    o.redraw = () => {
      const t = pos(o.value), now = performance.now();
      fill.style.left = (Math.min(zero, t) * 100).toFixed(1) + "%";
      fill.style.width = (Math.abs(t - zero) * 100).toFixed(1) + "%";
      if (isDb && !bipolar) fill.style.background = t > 0.9 ? "#ef4444" : t > 0.75 ? "#e0a02a" : "var(--accent)";
      if (peak.parentNode) {
        if (t >= peakT || now - peakAt > 1000) { peakT = Math.max(t, now - peakAt > 1000 ? t : peakT); peakAt = now; }
        peak.style.left = (peakT * 100).toFixed(1) + "%";
      }
      val.textContent = fmtOutput(o);
    };
    o.redraw();
    return el;
  }

  // Output ports are rendered purely from their LV2 metadata (range, units, scale points); there are
  // deliberately no per-plugin widgets. Plugin-specific GUIs are the job of modgui, not of this client.
  function makeOutputs(slot) {
    if (!slot.outputs.size) return null;
    const box = document.createElement("div");
    box.className = "outs";
    for (const o of slot.outputs.values()) box.appendChild(makeMeter(o));
    return box;
  }

  function buildParams(slot) {
    const box = document.createElement("div");
    box.className = "params";
    if (!st.meta.has(slot.uri)) { box.innerHTML = '<div class="empty">Loading parameters…</div>'; return box; }
    if (slot.controls.size === 0 && slot.files.size === 0 && slot.outputs.size === 0 && !(slot.props && slot.props.size)) { box.innerHTML = '<div class="empty">No controllable parameters</div>'; return box; }
    const outs = makeOutputs(slot);
    if (outs) box.appendChild(outs);
    if (slot.props && slot.props.size) {
      const pl = document.createElement("div");
      pl.className = "props";
      const kn = document.createElement("div"); kn.className = "knobs" + (st.sliders ? " sl" : "");
      for (const pr of slot.props.values()) { const e = makeProp(slot, pr); (pr.kind === "int" || pr.kind === "float" ? kn : pl).appendChild(e); }
      if (pl.children.length) box.appendChild(pl);
      if (kn.children.length) box.appendChild(kn);
    }
    if (slot.files.size) {
      const fl = document.createElement("div");
      fl.className = "files";
      for (const f of slot.files.values()) {
        const row = document.createElement("div");
        row.className = "filerow";
        row.innerHTML = '<div class="fi"><div class="fl"></div><div class="fv"></div></div><button>Choose…</button>';
        row.querySelector(".fl").textContent = f.name;
        const fv = row.querySelector(".fv");
        fv.textContent = f.value ? f.value.split("/").pop() : "none chosen";
        if (!f.value) fv.classList.add("none");
        row.querySelector("button").addEventListener("click", () => openFilePicker(slot, f));
        fl.appendChild(row);
      }
      box.appendChild(fl);
    }
    if (slot.controls.size) {
      const all = [...slot.controls.values()];
      const panel = all.filter((c) => c.inPanel);
      const showAll = st.allParams.has(slot.uri) || panel.length === 0;       // no panel info -> show everything
      // sorted by kind so rows never mix cells of different heights: knobs (or sliders), then switches / buttons, then lists (full width);
      // port groups declared by the plugin (few do) become sections
      const list = showAll ? all : panel, groups = new Map();
      for (const c of list) { const k = c.group || ""; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(c); }
      const named = [...groups.keys()].some((k) => k);
      for (const [name, items] of groups) {
        if (named && name) { const h = document.createElement("div"); h.className = "grp"; h.textContent = name; box.appendChild(h); }
        const part = (cls, pick) => {
          const sel = items.filter(pick); if (!sel.length) return;
          const g = document.createElement("div"); g.className = cls;
          for (const c of sel) g.appendChild(makeControl(slot, c));
          box.appendChild(g);
        };
        part("knobs" + (st.sliders ? " sl" : ""), (c) => c.kind === "knob");
        const compact = (c) => c.kind === "enum" && c.points.every((pt) => String(pt.label).length <= 8);     // a short list (".wav") shares the row with the switches
        part("knobs sw", (c) => c.kind === "toggle" || c.kind === "trigger" || compact(c));
        part("enums", (c) => c.kind === "enum" && !compact(c));
      }
      const extra = all.length - panel.length;
      if (extra > 0 && panel.length > 0) {                                   // the MOD panel hides some parameters
        const more = document.createElement("button");
        more.className = "more-params";
        more.textContent = showAll ? "Main parameters only" : `All parameters (+${extra})`;
        more.addEventListener("click", () => {
          if (st.allParams.has(slot.uri)) st.allParams.delete(slot.uri); else st.allParams.add(slot.uri);
          prefSave("allParams", [...st.allParams]);
          scheduleRender();
        });
        box.appendChild(more);
      }
    }
    return box;
  }

  return { buildParams };
}
