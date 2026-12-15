import { fmtUnit } from "./units.ts";
import { createApi, parseWs } from "./mod-api.ts";
import { prefLoad, prefSave } from "./prefs.ts";
import { createControls } from "./controls.ts";
import { createRail } from "./rail.ts";
import { createGraph } from "./graph.ts";
import { createPickers } from "./picker.ts";
import { createSheets } from "./sheets.ts";
import { createRack } from "./rack.ts";
import { sortSlots } from "./routing.ts";
import type { ViewMode } from "./types.ts";
import { createState, newSlot, applyMeta as applyMetaData } from "./model.ts";

/*
 * Mirror of the MOD protocol subset used by src/mod_rack/mod_client.py.
 * Names follow mod_client.py where possible:
 *   WsProtocol.parse   -> parseWs()
 *   effect_get         -> effectGet()
 *   effect_image       -> effectImageUrl()
 *   effect_add         -> effectAdd()
 *   effect_remove      -> effectRemove()
 *   effect_param_set   -> effectParamSet()
 *   effect_bypass      -> effectBypass()
 *   plugin_pos         -> effectPosition()
 * WS: text commands on ws://<host>:18181/websocket. REST: http://<host>:18181.
 */
(() => {
  const $ = (id: string): any => document.getElementById(id);
  const PORT = 18181;

  const st = createState();

  const $log = $("log");
  function log(msg) {
    $log.textContent = `${new Date().toLocaleTimeString()}  ${msg}\n` + $log.textContent;
    $log.textContent = $log.textContent.slice(0, 20000);
  }
  const setLog = (open) => { document.body.classList.toggle("log-open", open); if (open) setGraph(false); };
  // ---------- graph: the chain as a snake (left->right, then right->left, ...) ----------
  const setGraph = (open) => { document.body.classList.toggle("graph-open", open); if (open) { document.body.classList.remove("log-open"); refreshGraph(); } };
  function refreshGraph() { scheduleRail(); graph.render(); }
  st.rail = prefLoad("rail", [false])[0] === true;                                       // the links rail is optional; the choice is remembered
  $("railbtn").classList.toggle("on", st.rail);
  $("railbtn").addEventListener("click", () => { st.rail = !st.rail; prefSave("rail", [st.rail]); $("railbtn").classList.toggle("on", st.rail); scheduleRail(); });
  st.sliders = prefLoad("sliders", [false])[0] === true;                              // sliders instead of knobs; remembered
  const MODE_LABEL = { accordion: "Auto-collapse", multi: "Keep open", popup: "Popups" };
  const showAcBtn = () => { $("acbtn").textContent = MODE_LABEL[st.mode]; $("acbtn").dataset.state = st.mode; };
  showAcBtn();
  $("acbtn").addEventListener("click", () => {                                                       // cycles: auto-collapse -> keep open -> popups
    const order = ["accordion", "multi", "popup"];
    st.mode = order[(order.indexOf(st.mode) + 1) % 3] as ViewMode; prefSave("mode", [st.mode]); showAcBtn();
    closePopup();
    if (st.mode === "popup") st.open.clear();
    else if (st.mode === "accordion" && st.open.size > 1) { const last = [...st.open].pop(); st.open.clear(); st.open.add(last); }   // keep only the last opened one
    else if (st.mode === "multi") saveOpen();                                                       // from now on the expanded slots are remembered
    scheduleRender();
  });
  st.rackStyle = prefLoad("style", [false])[0] === true;                              // plain cards or studio rack faceplates; remembered
  const showStyleBtn = () => { document.body.classList.toggle("rackstyle", st.rackStyle); $("stylebtn").textContent = st.rackStyle ? "Rack" : "Cards"; $("stylebtn").dataset.state = st.rackStyle ? "rack" : "cards"; };
  showStyleBtn();
  $("stylebtn").addEventListener("click", () => { st.rackStyle = !st.rackStyle; prefSave("style", [st.rackStyle]); showStyleBtn(); scheduleRail(); });
  const showSlBtn = () => { $("slbtn").textContent = st.sliders ? "Sliders" : "Knobs"; $("slbtn").dataset.state = st.sliders ? "sliders" : "knobs"; };   // the label names the current mode
  showSlBtn();
  $("slbtn").addEventListener("click", () => { st.sliders = !st.sliders; prefSave("sliders", [st.sliders]); showSlBtn(); scheduleRender(); });
  $("graphbtn").addEventListener("click", () => setGraph(!document.body.classList.contains("graph-open")));
  $("graph-close").addEventListener("click", () => setGraph(false));
  $("logbtn").addEventListener("click", () => setLog(!document.body.classList.contains("log-open")));
  $("log-close").addEventListener("click", () => setLog(false));
  $("logbg").addEventListener("click", () => { setLog(false); setGraph(false); });
  $("log-clear").addEventListener("click", () => { $log.textContent = ""; });
  function setStatus(t) { $("status").textContent = t; }

  const isDemo = (label) => { const sl = st.slots.get(label); return !!(sl && sl.demo); };   // synthetic slots stay local
  const { apiGet, effectList, effectGet, effectImageUrl, effectAdd, presetCall, effectRemove,
          wsSend, effectParamSet, effectBypass, effectPatchSet, effectPosition } = createApi({ st, log: (m) => log(m), isDemo });
  const { makeControl, makeProp } = createControls({ st, effectParamSet, wsSend });
  const orderedLabels = () => orderedSlots().map((s) => s.label);
  const { scheduleRail, railRO } = createRail({ st, $, getCards: () => cards, orderedLabels, hasSignalPorts });
  const graph = createGraph({ st, $, getCards: () => cards, orderedLabels, effectImageUrl, closeGraph: () => setGraph(false) });
  const { openPicker, closePicker, openFilePicker, closeFilePicker, refreshPicker } = createPickers({
    st, $, log, apiGet, effectList, effectImageUrl, effectAdd, effectRemove, effectPatchSet,
    orderedSlots: () => orderedSlots(), reorderSlots: (list, from, to) => reorderSlots(list, from, to), scheduleRender: () => scheduleRender(), connect: () => connect() });
  const { openSlotMenu, syncTransportSheet, presetChanged, closeSlotMenu } = createSheets({
    st, $, log, wsSend, effectGet, presetCall, openPicker, prefSave,
    removeSlot: (s) => removeSlot(s), clearAll: () => clearAll(), hasModgui: (s) => hasModgui(s), wantsModSkin: (s) => wantsModSkin(s), scheduleRender: () => scheduleRender() });

  // ---------- model ----------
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

  // ---------- status chips (cpu / xruns / ram / clock / transport) ----------
  const stat = { xruns: 0, flashTimer: 0 };
  function setBar(id, pct, label) {
    const el = $(id);
    el.hidden = false;
    el.querySelector("i").style.width = Math.min(100, Math.max(0, pct)) + "%";
    el.querySelector("span").textContent = label;
    el.classList.toggle("warn", pct >= 60 && pct < 85);
    el.classList.toggle("hot", pct >= 85);
  }
  function updateStats(ev) {
    switch (ev.type) {
      case "stats": {
        setBar("s-cpu", ev.cpu, `CPU ${ev.cpu.toFixed(1)}%`);
        const xr = $("s-xr");
        if (ev.xruns > stat.xruns) {                       // new xrun: flash like the official UI
          xr.classList.add("flash");
          clearTimeout(stat.flashTimer);
          stat.flashTimer = setTimeout(() => xr.classList.remove("flash"), 500);
        }
        stat.xruns = ev.xruns;
        xr.textContent = ev.xruns === 1 ? "1 Xrun" : `${ev.xruns} Xruns`;
        xr.classList.toggle("bad", ev.xruns > 0);
        break;
      }
      case "sysStats": {
        setBar("s-ram", ev.mem, `RAM ${ev.mem.toFixed(0)}%`);
        const parts = [];
        if (ev.freq) parts.push(`${(ev.freq / 1e6).toFixed(1)} GHz`);
        if (ev.temp) parts.push(`${Math.round(ev.temp / 1000)} °C`);
        $("s-sys").hidden = parts.length === 0;
        $("s-sys").textContent = parts.join(" / ");
        break;
      }
      case "preset": {
        const sl = st.slots.get(ev.label); if (sl) { sl.preset = ev.uri; presetChanged(sl.label); }
        break;
      }
      case "transport": {
        const el = $("s-bpm");
        el.hidden = false;
        st.transport = { rolling: ev.rolling, bpm: ev.bpm, bpb: ev.bpb }; el.style.cursor = "pointer"; el.title = "Transport: tempo, time signature, play / stop";
        syncTransportSheet();
        break;
      }
    }
  }
  $("s-xr").addEventListener("click", async () => {
    if (!stat.xruns) return;
    try {
      await fetch(`${st.base}/reset_xruns/`, { method: "POST" });
      stat.xruns = 0;
      $("s-xr").textContent = "0 Xruns"; $("s-xr").classList.remove("bad");
    } catch (e) { log(`reset_xruns: ${e.message}`); }
  });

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

  // the signal order, exactly as the router computes it (GridLayoutManager.sort_slots: rows by y within a threshold, then x, then label)
  function orderedSlots() {
    return sortSlots([...st.slots.values()]);
  }

  // what the rack shows: slots with signal ports first (router order), then the ones without any port (Notes, ...) in their own group
  function displaySlots() {
    const all = orderedSlots(), sig = all.filter(hasSignalPorts);
    return { list: [...sig, ...all.filter((x) => !hasSignalPorts(x))], nSig: sig.length };
  }

  // ---------- connection ----------
  function connect() {
    // "host:port" as typed; a bare host means the MOD port. By default we use the
    // page's own origin (served through serve.py), which is same-origin with MOD.
    const typed = $("host").value.trim() || location.host || `127.0.0.1:${PORT}`;
    const hostPort = typed.includes(":") ? typed : `${typed}:${PORT}`;
    st.base = `http://${hostPort}`;
    st.wsUrl = `ws://${hostPort}/websocket`;
    if (st.ws) { st.ws.onclose = null; st.ws.close(); }
    clearTimeout(st.reconnectTimer);
    st.manualClose = false;
    setStatus(`connecting to ${st.wsUrl}…`);
    const ws = new WebSocket(st.wsUrl);
    st.ws = ws;
    ws.onopen = () => {
      st.slots.clear();                       // MOD replays the full state on connect
      setStatus(`connected: ${st.wsUrl}`); $("connect").textContent = "Disconnect"; log("open");
    };
    ws.onclose = () => {
      if (st.ws !== ws) return;
      setStatus("disconnected"); $("connect").textContent = "Connect"; log("close");
      if (!st.manualClose) {                  // auto-reconnect (proxy/MOD restart, idle drop)
        st.reconnectTimer = setTimeout(connect, 1000);
        setStatus("disconnected, reconnecting…");
      }
    };
    ws.onerror = () => setStatus("connection error");
    ws.onmessage = (e) => {
      const ev = parseWs(e.data);
      if (ev) applyEvent(ev);
    };
  }

  // ---------- rack: the cards, render loop, popup, drag-reorder (rack.ts) ----------
  const { cards, scheduleRender, saveOpen, removeSlot, clearAll, closePopup, touchCard, orderChanged, reorderSlots } = createRack({
    st, $, log, prefSave, effectRemove, effectBypass, effectPosition, effectImageUrl, railRO, scheduleRail, refreshGraph,
    openSlotMenu: (s) => openSlotMenu(s), hasSignalPorts: (s) => hasSignalPorts(s), wantsModSkin: (s) => wantsModSkin(s), buildSkin: (s) => buildSkin(s),
    buildParams: (s) => buildParams(s), postSkin: (s, msg) => postSkin(s, msg), skinMaxH: () => skinMaxH(), displaySlots: () => displaySlots() });

  // ---------- MOD GUI (modgui) in an isolated iframe ----------
  // The official modgui engine needs jQuery 1.9, a global `desktop` and its own CSS, so each expanded slot
  // gets modgui-embed.html in an iframe and we talk to it by postMessage. This page keeps the single MOD
  // websocket: host events are forwarded down, control changes come back up and are sent to MOD here.
  const hasModgui = (slot) => !!(st.meta.get(slot.uri) && st.meta.get(slot.uri).gui && st.meta.get(slot.uri).gui.iconTemplate);
  const wantsModSkin = (slot) => hasModgui(slot) && st.skin.get(slot.uri) === "mod";

  function postSkin(slot, msg) {
    const k = slot && slot.skin;
    if (k && k.ready && k.frame.contentWindow) k.frame.contentWindow.postMessage(msg, location.origin);
  }
  // height available for one plugin panel: the window minus the sticky header and the slot's own head
  function skinMaxH() {
    const hdr = document.querySelector("header");
    return Math.max(240, window.innerHeight - (hdr ? hdr.offsetHeight : 0) - ($("stats").parentElement.offsetHeight || 0) - 115);   // 115 = slot head + gaps
  }
  window.addEventListener("resize", () => { for (const sl of st.slots.values()) postSkin(sl, { type: "viewport", maxh: skinMaxH() }); });
  function sendSkinInit(slot) {
    postSkin(slot, {
      type: "init", bypassed: slot.bypassed, maxh: skinMaxH(),
      values: [...slot.values.entries()],
      outputs: [...slot.outputValues.entries()],
      files: [...slot.fileValues.entries()].map(([u, v]) => [u, "p", v]),
      patches: [...(slot.patchValues || new Map()).entries()].map(([u, [t, v]]) => [u, t, v]),
    });
  }
  function buildSkin(slot) {
    const box = document.createElement("div");
    box.className = "params skin-box";
    const f = document.createElement("iframe");
    f.className = "skinframe";
    f.title = slot.name || slot.label;
    f.src = `/modgui-embed.html?label=${encodeURIComponent(slot.label)}&uri=${encodeURIComponent(slot.uri)}&bypassed=${slot.bypassed ? 1 : 0}`;
    f.style.height = Math.min(st.skinH.get(slot.uri) || 140, skinMaxH()) + "px";   // last known size, so the box does not jump
    slot.skin = { frame: f, ready: false, box };
    box.classList.add("loading");                      // spinner until the panel is measured and fitted
    const spin = document.createElement("div"); spin.className = "spin";
    box.appendChild(f); box.appendChild(spin);
    slot.skin.reveal = () => box.classList.remove("loading");
    setTimeout(slot.skin.reveal, 6000);                // never hide the frame for good
    return box;
  }
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (e.origin !== location.origin || !m || m.src !== "modgui") return;
    const slot = st.slots.get(m.label);
    if (!slot || !slot.skin || e.source !== slot.skin.frame.contentWindow) return;
    switch (m.type) {
      case "ready": slot.skin.ready = true; sendSkinInit(slot); break;
      case "size": slot.skin.frame.style.height = m.height + "px"; if (m.height > 0 && st.skinH.get(slot.uri) !== m.height) { st.skinH.set(slot.uri, m.height); prefSave("skinH", [...st.skinH]); } if (!slot.skin.settling) { const k = slot.skin; k.settling = true; setTimeout(() => k.reveal(), 150); }   // let the embed's first re-fits (fonts, images) settle
        break;
      case "error": log(`modgui ${slot.label}: ${m.message}`); slot.skin.reveal(); break;
      case "change":
        if (m.symbol === ":bypass") {
          slot.bypassed = Number(m.value) > 0;
          effectBypass(slot.label, slot.bypassed);
          touchCard(slot);
        } else {
          slot.values.set(m.symbol, m.value);
          const c = slot.controls.get(m.symbol);
          if (c) c.value = m.value;
          effectParamSet(slot.label, m.symbol, m.value);
        }
        break;
      case "patchSet": if (!slot.demo) wsSend(`patch_set /graph/${slot.label} ${m.uri} ${m.vtype} ${m.value}`); break;
      case "patchGet": if (!slot.demo) wsSend(`patch_get /graph/${slot.label} ${m.uri}`); break;
    }
  });

  // does the plugin have any audio / MIDI / CV port? (unknown until /effect/get has arrived: assume yes)
  function hasSignalPorts(slot) {
    const m = st.meta.get(slot.uri);
    if (!m || !m.ports) return true;
    return ["audio", "midi", "cv"].some((k) => ["input", "output"].some((d) => ((m.ports[k] || {})[d] || []).length > 0));
  }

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

  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closePopup(); setLog(false); setGraph(false); closeSlotMenu(); closePicker(); closeFilePicker(); } });

  // ---------- views: our rack view / the official MOD UI (same origin through serve.py) ----------
  function setView(v) {
    document.body.dataset.view = v;
    document.querySelectorAll("#tabs button").forEach((b: HTMLElement) => b.classList.toggle("on", b.dataset.view === v));
    document.documentElement.style.setProperty("--hdr", document.querySelector("header").offsetHeight + "px");
    document.documentElement.style.setProperty("--ftr", document.querySelector("footer").offsetHeight + "px");
    const fr = $("mod-frame");
    if (v === "mod" && !fr.getAttribute("src")) fr.src = "/_mod/";       // loaded lazily, on first open
    try { sessionStorage.setItem("view", v); } catch (e) {}
  }
  new ResizeObserver(() => document.documentElement.style.setProperty("--ftr", document.querySelector("footer").offsetHeight + "px")).observe(document.querySelector("footer"));
  // scale of the official UI: the frame always "sees" ~MODUI_W px of width (1.0 on a desktop window, smaller on phones)
  const MODUI_W = Number(new URLSearchParams(location.search).get("modw")) || 1100;
  const fixedZoom = parseFloat(new URLSearchParams(location.search).get("modzoom"));     // ?modzoom=0.7 forces a value
  function applyModZoom() {
    const z = fixedZoom > 0.2 && fixedZoom <= 1.5 ? fixedZoom : Math.min(1, Math.max(0.35, window.innerWidth / MODUI_W));
    document.documentElement.style.setProperty("--modzoom", z.toFixed(3));
  }
  window.addEventListener("resize", applyModZoom);
  applyModZoom();
  $("tabs").addEventListener("click", (e: any) => { if (e.target.dataset.view) setView(e.target.dataset.view); });
  window.addEventListener("resize", () => setView(document.body.dataset.view || "rack"));

  // ---------- demo (?demo=tuner): a synthetic Instrument Tuner slot with simulated output_set events ----------
  // Uses the plugin's real /effect/get metadata and the normal event path, but never talks to MOD.
  const DEMO = new URLSearchParams(location.search).get("demo");
  if (DEMO === "tuner") {
    const URI = "http://gareus.org/oss/lv2/tuna#mod", LABEL = "Tuner_demo";
    const STRINGS = [82.41, 110.0, 146.83, 196.0, 246.94, 329.63];            // E A D G B E
    const t0 = performance.now();
    setInterval(() => {
      if (!st.slots.has(LABEL)) {
        applyEvent({ type: "add", label: LABEL, uri: URI, x: 99999, y: 99999, bypassed: false });
        const sl = st.slots.get(LABEL); if (sl) { sl.demo = true; st.open.add(LABEL); scheduleRender(); }
      }
      const t = (performance.now() - t0) / 1000, cycle = 5, i = Math.floor(t / cycle), ph = (t % cycle) / cycle;
      const target = STRINGS[i % STRINGS.length];
      const emit = (symbol, value) => applyEvent({ type: "output", label: LABEL, symbol, value });
      if (ph < 0.15) {                                                          // silence between plucks
        emit("freq_out", 0); emit("rms", -100); emit("cent", 0); emit("note", 0); emit("octave", -1); emit("accuracy", -100);
        return;
      }
      const flat = -38 * Math.pow(1 - Math.min(1, (ph - 0.15) / 0.6), 2);      // string slowly tuned up to pitch
      const cents = flat + (Math.random() - 0.5) * 3;
      const f = target * Math.pow(2, cents / 1200);
      const midi = Math.round(69 + 12 * Math.log2(target / 440));
      emit("freq_out", f); emit("cent", cents); emit("note", ((midi % 12) + 12) % 12); emit("octave", Math.floor(midi / 12) - 1);
      emit("rms", -22 - 30 * ph + (Math.random() - 0.5) * 4); emit("accuracy", Math.max(-100, Math.min(100, -Math.abs(cents) * 2)));
    }, 100);
  }

  // ---------- router link: only the whitelist for now (greys out plugins the router would drop) ----------
  (function routerLink() {
    const q = new URLSearchParams(location.search).get("router");
    const url = `ws://${q || `${location.hostname || "127.0.0.1"}:9000`}`;
    let ws;
    const open = () => {
      try { ws = new WebSocket(url); } catch (e) { return setTimeout(open, 5000); }
      ws.onopen = () => ws.send(JSON.stringify({ cmd: "config_get" }));
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.event !== "config" || !Array.isArray(m.plugins)) return;
        st.allowed = new Set(m.plugins.map((x) => x.uri));
        refreshPicker();                       // the whitelist changed: redraw the list if it is open
      };
      ws.onclose = () => { st.allowed = null; setTimeout(open, 5000); };
      ws.onerror = () => { try { ws.close(); } catch (e) {} };
    };
    open();
  })();

  $("connect").addEventListener("click", () => {
    if (st.ws && st.ws.readyState === WebSocket.OPEN) { st.manualClose = true; st.ws.close(); } else connect();
  });
  $("host").value = location.host || `127.0.0.1:${PORT}`;
  connect();
  setView((() => { try { return sessionStorage.getItem("view"); } catch (e) { return null; } })() || "rack");
})();
