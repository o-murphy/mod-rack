// The bottom sheets: slot action menu (long press on a header), plugin presets, transport (tap the BPM chip).
// createSheets({ ... }) -> { openSlotMenu, openPresets, openTransport, syncTransportSheet, presetChanged, closeSlotMenu }

export const TR = { bpm: [20, 280], bpb: [1, 16] };                  // MOD accepts these (denominator is always 4)
export const clampBpm = (v) => Math.min(TR.bpm[1], Math.max(TR.bpm[0], Math.round(v * 10) / 10));
export const clampBpb = (v) => Math.min(TR.bpb[1], Math.max(TR.bpb[0], v));
export const transportLabel = (t) => `${t.rolling ? "▶" : "■"} ${t.bpm.toFixed(1)} BPM · ${t.bpb}/4`;

export function createSheets({ st, $, log, wsSend, effectGet, presetCall, openPicker, removeSlot, clearAll,
                               hasModgui, wantsModSkin, prefSave, scheduleRender }) {
  let presetsFor = null;
  // ---------- slot action menu (long press on a header) ----------
  const ctx = $("ctxmenu"), ctxSheet = $("ctxsheet");
  const closeSlotMenu = () => { ctx.classList.remove("show"); presetsFor = null; };
  function openSlotMenu(slot) {
    ctxSheet.innerHTML = "";
    const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = slot.name || slot.label; ctxSheet.appendChild(ttl);
    const item = (text, fn, cls?: string, parent = ctxSheet) => {
      const b = document.createElement("button"); b.textContent = text; if (cls) b.className = cls;
      b.addEventListener("click", () => { closeSlotMenu(); fn(); }); parent.appendChild(b);
    };
    const pair = document.createElement("div"); pair.className = "pair"; ctxSheet.appendChild(pair);        // "before" and "after" share one row
    item("↑ Add before", () => openPicker({ label: slot.label, where: "before" }), "", pair);
    item("↓ Add after", () => openPicker({ label: slot.label, where: "after" }), "", pair);
    const rv = document.createElement("div"); rv.className = "pair"; ctxSheet.appendChild(rv);                 // Replace and the view switch share one row
    item("⇄ Replace", () => openPicker({ label: slot.label, where: "replace" }), "", rv);
    if (hasModgui(slot)) {
      const mod = wantsModSkin(slot);
      item(mod ? "☰ Standard view" : "🎛 MOD view", () => {
        st.skin.set(slot.uri, mod ? "generic" : "mod"); prefSave("skin", [...st.skin]); scheduleRender();
      }, "", rv);
    }
    item("💾 Presets", () => openPresets(slot));
    const del = document.createElement("div"); del.className = "pair"; ctxSheet.appendChild(del);              // Delete next to Clear all
    item("🗑 Delete", () => removeSlot(slot), "danger", del);
    item("🗑 Clear all", clearAll, "danger", del);
    item("✕ Cancel", () => {}, "cancel");
    ctx.classList.add("show");
  }
  // ---------- plugin presets (sheet): load / save as new / overwrite / delete, the same endpoints as the official UI ----------
  let presetList = [];
  async function openPresets(slot) {
    presetsFor = slot.label; presetList = [];
    renderPresets();
    ctx.classList.add("show");
    try { presetList = (await effectGet(slot.uri)).presets || []; } catch (e) { log(`presets: ${e.message || e}`); }
    renderPresets();
  }
  function renderPresets() {
    const slot = st.slots.get(presetsFor); if (!slot) return closeSlotMenu();
    ctxSheet.innerHTML = "";
    const mk = (tag: string, cls?: string, text?: string) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
    ctxSheet.appendChild(mk("div", "ttl", `${slot.name || slot.label} - presets`));
    const list = mk("div", "plist"); ctxSheet.appendChild(list);
    const valid = presetList.filter((p) => p.valid !== false);
    if (!valid.length) list.appendChild(mk("div", "ttl", "No presets"));
    const run = async (what, params) => {
      try {
        const r = await presetCall(what, slot.label, params);
        if (r === false || (r && r.ok === false)) log(`preset ${what}: refused`);
        else if ((what === "save_new" || what === "save_replace") && r && r.uri) slot.preset = r.uri;     // like the official UI: the saved preset becomes the current one (its uri can change)
        else if (what === "delete") slot.preset = "";
      }
      catch (e) { log(`preset ${what} failed: ${e.message || e}`); }
      try { presetList = (await effectGet(slot.uri)).presets || []; } catch (e) { /* keep the old list */ }
      renderPresets();
    };
    for (const p of valid) {
      const row = mk("div", "prow"), b = mk("button", slot.preset === p.uri ? "cur" : "", (slot.preset === p.uri ? "● " : "") + (p.label || p.uri));
      b.addEventListener("click", () => { slot.preset = p.uri; run("load", { uri: p.uri }); });
      row.appendChild(b);
      if (p.path && slot.preset === p.uri) {              // MOD only overwrites / deletes the user preset that is currently loaded (like its own UI)
        const sv = mk("button", "ic", "💾"), rm = mk("button", "ic danger", "🗑");
        sv.title = "Overwrite with the current values"; rm.title = "Delete";
        sv.addEventListener("click", () => { if (confirm(`Overwrite "${p.label}" with the current values?`)) run("save_replace", { uri: p.uri, bundle: p.path, name: p.label }); });
        rm.addEventListener("click", () => { if (confirm(`Delete preset "${p.label}"?`)) run("delete", { uri: p.uri, bundle: p.path }); });
        row.appendChild(sv); row.appendChild(rm);
      }
      list.appendChild(row);
    }
    const nw = mk("button", "", "＋ Save current as new…");
    nw.addEventListener("click", () => { const name = (prompt("Preset name") || "").trim(); if (name) run("save_new", { name }); });
    ctxSheet.appendChild(nw);
    const cl = mk("button", "cancel", "✕ Close"); cl.addEventListener("click", () => { presetsFor = null; closeSlotMenu(); }); ctxSheet.appendChild(cl);
  }
  // ---------- transport sheet (tap the BPM chip): play / stop, tempo, time signature - the same commands as the official UI ----------
  let trEls = null;
  function syncTransportSheet() {                                                  // MOD does not echo transport changes back to the sender, so the chip is updated here
    const t = st.transport; if (!t) return;
    $("s-bpm").textContent = transportLabel(t);
    if (!trEls) return;
    trEls.play.textContent = st.transport.rolling ? "■ Stop" : "▶ Play";
    if (document.activeElement !== trEls.bpm) trEls.bpm.value = st.transport.bpm.toFixed(1);
    trEls.bpb.textContent = `${st.transport.bpb} / 4`;
  }
  function openTransport() {
    if (!st.transport) return;
    ctxSheet.innerHTML = "";
    const mk = (tag: string, cls?: string, text?: string) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
    const row = (...kids) => { const r = mk("div", "tr-row"); kids.forEach((k) => r.appendChild(k)); ctxSheet.appendChild(r); return r; };
    ctxSheet.appendChild(mk("div", "ttl", "Transport"));
    const play = mk("button", "", ""); play.addEventListener("click", () => { const r = !st.transport.rolling; st.transport.rolling = r; wsSend(`transport-rolling ${r ? 1 : 0}`); syncTransportSheet(); });
    row(play);
    const setBpm = (v) => { v = clampBpm(v); if (!isFinite(v)) return; st.transport.bpm = v; wsSend(`transport-bpm ${v}`); syncTransportSheet(); };
    const bpm = mk("input", "tr-in") as HTMLInputElement; bpm.type = "number"; bpm.step = "0.1"; bpm.min = String(TR.bpm[0]); bpm.max = String(TR.bpm[1]); bpm.inputMode = "decimal";
    bpm.addEventListener("change", () => setBpm(parseFloat(bpm.value)));
    const bm = mk("button", "", "−"), bp = mk("button", "", "+");
    bm.addEventListener("click", () => setBpm(st.transport.bpm - 1)); bp.addEventListener("click", () => setBpm(st.transport.bpm + 1));
    const lb = mk("span", "tr-lb", "BPM"); row(lb, bm, bpm, bp);
    const setBpb = (v) => { v = clampBpb(v); st.transport.bpb = v; wsSend(`transport-bpb ${v}`); syncTransportSheet(); };
    const bpb = mk("span", "tr-val"), sm = mk("button", "", "−"), sp = mk("button", "", "+");
    sm.addEventListener("click", () => setBpb(st.transport.bpb - 1)); sp.addEventListener("click", () => setBpb(st.transport.bpb + 1));
    row(mk("span", "tr-lb", "Beats"), sm, bpb, sp);
    const cl = mk("button", "cancel", "✕ Close"); cl.addEventListener("click", closeSlotMenu); ctxSheet.appendChild(cl);
    trEls = { play, bpm, bpb }; syncTransportSheet();
    ctx.classList.add("show");
  }
  $("s-bpm").addEventListener("click", openTransport);
  ctx.addEventListener("click", (e) => { if (e.target === ctx) closeSlotMenu(); });
  // a preset event from MOD: refresh the sheet when it shows that plugin
  const presetChanged = (label) => { if (presetsFor === label) renderPresets(); };

  return { openSlotMenu, openPresets, openTransport, syncTransportSheet, presetChanged, closeSlotMenu };
}
