import { fmtUnit } from "./units.js";
import { createApi, parseWs, stripPrefix } from "./mod-api.js";
import { prefLoad, prefSave } from "./prefs.js";
import { createControls } from "./controls.js";
import { createRail } from "./rail.js";
import { createGraph } from "./graph.js";
import { createState, newSlot, applyMeta as applyMetaData, ATOM_PATH } from "./model.js";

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
  const $ = (id) => document.getElementById(id);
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
    st.mode = order[(order.indexOf(st.mode) + 1) % 3]; prefSave("mode", [st.mode]); showAcBtn();
    closePopup();
    if (st.mode === "popup") st.open.clear();
    else if (st.mode === "accordion" && st.open.size > 1) { const last = [...st.open].pop(); st.open.clear(); st.open.add(last); }   // keep only the last opened one
    else if (st.mode === "multi") saveOpen();                                                       // from now on the expanded slots are remembered
    scheduleRender();
  });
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
        const sl = st.slots.get(ev.label); if (sl) { sl.preset = ev.uri; if (presetsFor === sl.label) renderPresets(); }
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

  // same key as GridLayoutManager.get_clustered_rows: y, then x, then label
  function orderedSlots() {
    return [...st.slots.values()].sort((a, b) => (a.y - b.y) || (a.x - b.x) || a.label.localeCompare(b.label));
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

  // ---------- render ----------
  function scheduleRender() {
    if (st.renderQueued) return;
    st.renderQueued = true;
    requestAnimationFrame(() => { st.renderQueued = false; if (st.reorder) { st.renderPending = true; return; } renderChain(); });
  }

  // Dominant colour of the thumbnail -> dark tinted gradient for the slot background.
  // Needs a same-origin image (served through serve.py); cross-origin taints the canvas.
  function dominantTint(img) {
    try {
      const W = 24, H = 24;
      const cv = document.createElement("canvas");
      cv.width = W; cv.height = H;
      const ctx = cv.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, W, H);
      const d = ctx.getImageData(0, 0, W, H).data;
      let r = 0, g = 0, b = 0, sum = 0;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] < 128) continue;                       // skip transparent pixels
        const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
        const sat = mx === 0 ? 0 : (mx - mn) / mx;
        const w = 0.05 + sat * sat;                         // favour colourful pixels
        r += d[i] * w; g += d[i + 1] * w; b += d[i + 2] * w; sum += w;
      }
      if (!sum) return null;
      r /= 255 * sum; g /= 255 * sum; b /= 255 * sum;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, dl = mx - mn;
      let h = 0;
      if (dl) {
        if (mx === r) h = ((g - b) / dl) % 6; else if (mx === g) h = (b - r) / dl + 2; else h = (r - g) / dl + 4;
        h = Math.round(h * 60); if (h < 0) h += 360;
      }
      const sat = dl === 0 ? 0 : dl / (1 - Math.abs(2 * l - 1));
      const S = Math.round(Math.min(sat, 0.7) * 100);       // keep it muted
      return `hsl(${h} ${S}% 20%)`;                         // flat, darkened dominant colour
    } catch (e) { return null; }                            // tainted canvas etc.
  }

  // Cards are kept per slot label and updated in place: a toggle/knob/event only touches the
  // fields that changed, so thumbnails are never reloaded and knobs are not rebuilt.
  const cards = new Map();    // label -> { el, slot, idx, lbl, sub, byp, img, sig, extra }

  // remember which slots are expanded: the ids of the current slots are replaced, the ids of other pedalboards are kept
  function saveOpen() { if (st.accordion || st.popups) return; st.saved = st.saved.filter((l) => !st.slots.has(l)).concat([...st.open]).slice(-300); prefSave("open", st.saved); }
  async function removeSlot(slot) {
    if (slot.demo) { log("demo slot: nothing is removed in MOD"); return; }
    if (!confirm(`Delete ${slot.name || slot.label}?`)) return;
    st.saved = st.saved.filter((l) => l !== slot.label); prefSave("open", st.saved);        // deleted by the user: forget it
    try { await effectRemove(slot.label); log(`remove ${slot.label}`); }
    catch (e) { log(`remove failed: ${e.message || e}`); }
  }

  async function clearAll() {
    const all = [...st.slots.values()].filter((s) => !s.demo);
    if (!all.length) { log("nothing to clear"); return; }
    if (!confirm(`Delete ALL ${all.length} plugins?`)) return;
    for (const s of all) {
      st.saved = st.saved.filter((l) => l !== s.label);
      try { await effectRemove(s.label); log(`remove ${s.label}`); }
      catch (e) { log(`remove failed: ${e.message || e}`); }
    }
    prefSave("open", st.saved);
  }

  // popups mode: the card itself is shown as a full-screen dialog (between the header and the footer), so every
  // update (values, skin, bypass) keeps working; closing puts it back into the list
  function openPopup(slot) {
    st.popup = slot.label; st.open.clear(); st.open.add(slot.label);
    document.body.classList.add("popup-open"); scheduleRender(); scheduleRail();
  }
  function closePopup() {
    if (!st.popup) return;
    const label = st.popup; st.popup = null; st.open.delete(label);
    document.body.classList.remove("popup-open"); scheduleRender(); scheduleRail();
  }
  function createCard(slot) {
    setTimeout(() => { const c = cards.get(slot.label); if (c) railRO.observe(c.el); }, 0);
    const el = document.createElement("div");
    el.innerHTML = `
      <div class="head">
        <div class="grip" title="Drag">⠿</div>
        <div class="idx"></div>
        <img class="thumb" alt="">
        <div class="name"><div class="lbl"></div><div class="sub"></div></div>
        <button class="bypass"></button>
        <button class="popclose" title="Close">✕</button>
      </div>`;
    const c = { el, slot, sig: "", extra: [], tinted: false,
                idx: el.querySelector(".idx"), lbl: el.querySelector(".lbl"), sub: el.querySelector(".sub"),
                byp: el.querySelector(".bypass"), img: el.querySelector(".thumb") };

    const applyTint = () => {
      const tint = st.colors.get(slot.uri);
      if (tint) { el.style.background = tint; c.tinted = true; refreshGraph(); }
    };
    c.applyTint = applyTint;
    c.img.onerror = () => { c.img.style.visibility = "hidden"; };
    c.img.onload = () => {
      if (!st.colors.has(slot.uri)) { const t = dominantTint(c.img); if (t) st.colors.set(slot.uri, t); }
      applyTint();
    };
    c.img.src = effectImageUrl(slot.uri);                    // set once per card
    if (c.img.complete && c.img.naturalWidth) c.img.onload();
    applyTint();

    el.querySelector(".grip").addEventListener("pointerdown", (e) => {
      const grip = e.currentTarget, pid = e.pointerId;
      const begin = (y) => {
        if (st.open.size) {                 // collapse everything so the list is short and easy to reorder
          const top0 = el.getBoundingClientRect().top;
          st.open.clear(); saveOpen();
          renderChain();
          window.scrollBy(0, el.getBoundingClientRect().top - top0);   // keep the dragged card under the pointer
        }
        const { list, nSig } = displaySlots(), from = list.indexOf(slot);
        startDrag({ preventDefault() {}, currentTarget: grip, pointerId: pid, clientY: y }, el, list, from,
                  from < nSig ? [0, nSig - 1] : [nSig, list.length - 1]);      // a slot stays inside its own group
      };
      if (e.pointerType === "mouse") { e.preventDefault(); return begin(e.clientY); }
      // touch/pen: hold ~350 ms to start dragging, so scrolling over the handle doesn't reorder
      let y = e.clientY, x0 = e.clientX, armed = true;
      grip.classList.add("holding");
      const stop = () => { armed = false; clearTimeout(t); grip.classList.remove("holding"); grip.removeEventListener("pointermove", mv);
        grip.removeEventListener("pointerup", stop); grip.removeEventListener("pointercancel", stop); };
      const mv = (ev) => { y = ev.clientY; if (Math.abs(ev.clientX - x0) + Math.abs(ev.clientY - e.clientY) > 10) stop(); };
      const t = setTimeout(() => {
        if (!armed) return;
        stop();
        if (navigator.vibrate) navigator.vibrate(15);
        begin(y);
      }, 350);
      grip.addEventListener("pointermove", mv);
      grip.addEventListener("pointerup", stop);
      grip.addEventListener("pointercancel", stop);
    });
    // long press (or right click) on the header -> action menu
    const headEl = el.querySelector(".head");
    let lpTimer = 0, lpX = 0, lpY = 0;
    const lpCancel = () => { clearTimeout(lpTimer); lpTimer = 0; };
    headEl.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".grip, .bypass") || (e.pointerType === "mouse" && e.button !== 0)) return;
      lpX = e.clientX; lpY = e.clientY;
      lpCancel();
      lpTimer = setTimeout(() => { lpTimer = 0; c.lpAt = Date.now(); if (navigator.vibrate) navigator.vibrate(15); openSlotMenu(slot); }, 500);
    });
    headEl.addEventListener("pointermove", (e) => { if (lpTimer && Math.hypot(e.clientX - lpX, e.clientY - lpY) > 8) lpCancel(); });
    ["pointerup", "pointercancel", "pointerleave"].forEach((n) => headEl.addEventListener(n, lpCancel));
    headEl.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (e.target.closest(".grip")) return;
      lpCancel(); c.lpAt = Date.now(); openSlotMenu(slot);
    });
    el.querySelector(".head").addEventListener("click", (e) => {
      if (c.lpAt && Date.now() - c.lpAt < 700) return;      // the click that ends a long press
      const t = e.target;
      if (t.classList.contains("grip")) return;
      if (t.classList.contains("bypass")) {
        const next = !slot.bypassed;
        slot.bypassed = next;            // optimistic; MOD echoes param_set :bypass
        effectBypass(slot.label, next);
        postSkin(slot, { type: "param", symbol: ":bypass", value: next ? 1 : 0 });
        updateCard(c, slot, c.idxNum);   // only this button changes
        return;
      }
      if (st.popups) { if (st.popup === slot.label) closePopup(); else openPopup(slot); return; }     // popups: a full-screen dialog instead of expanding
      if (st.open.has(slot.label)) { st.open.delete(slot.label); saveOpen(); }
      else {
        if (st.accordion) st.open.clear();
        st.open.add(slot.label); saveOpen();
        // bring the expanded slot right under the sticky header so the whole panel is visible
        setTimeout(() => el.scrollIntoView({ block: "start", behavior: "smooth" }), 250);
      }
      scheduleRender();
    });
    return c;
  }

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

  function updateCard(c, slot, idx) {
    c.idxNum = idx;
    const isOpen = st.open.has(slot.label);
    c.el.className = "slot" + (isOpen ? " open" : "") + (st.popup === slot.label ? " popup" : "") + (c.el.classList.contains("dragging") ? " dragging" : "");
    c.idx.textContent = idx >= 0 ? idx + 1 : "";
    // friendly name (from /effect/get); the instance label (e.g. "screcord_13eEV0M0") is only a fallback
    c.lbl.textContent = slot.name || slot.label;
    c.sub.textContent = slot.brand || (slot.name && slot.name !== slot.label ? "" : slot.uri);
    c.byp.hidden = !hasSignalPorts(slot);                        // bypass means nothing for a plugin without audio / MIDI / CV ports (e.g. Notes)
    c.byp.className = "bypass" + (slot.bypassed ? " off" : "");
    c.byp.textContent = slot.bypassed ? "BYPASS" : "ON";
    if (!c.tinted) c.applyTint();

    // params + actions are rebuilt only when their structure changes (not on knob values)
    const useMod = isOpen && wantsModSkin(slot);
    const sig = !isOpen ? "" : useMod ? "mod|" + slot.uri : [
      "gen",
      st.meta.has(slot.uri) ? "m" : "-",
      [...slot.controls.keys()].join(","),
      st.allParams.has(slot.uri) ? "all" : "panel",
      st.sliders ? "sl" : "kn",
      [...(slot.props || new Map()).keys()].join(","),
      [...slot.outputs.keys()].join(","),
      [...slot.files.values()].map((f) => f.uri + "=" + f.value).join("|"),
    ].join("#");
    if (sig === c.sig) return;
    c.sig = sig;
    // the MOD GUI iframe is kept alive (just hidden) while the slot is collapsed, so re-opening is instant
    if (c.skinBox && (c.skinUri !== slot.uri || !wantsModSkin(slot))) {
      c.skinBox.remove(); c.skinBox = null; slot.skin = null;
    }
    if (c.skinBox && !isOpen) {                         // collapse: hide, keep
      c.skinBox.hidden = true; c.extra = [];
      return;
    }
    if (c.skinBox && useMod) {                          // expand: reuse the loaded iframe
      c.skinBox.hidden = false; c.extra = [c.skinBox];
      postSkin(slot, { type: "viewport", maxh: skinMaxH() });
      return;
    }
    c.extra.forEach((n) => n.remove());
    c.extra = [];
    slot.skin = null;
    if (!isOpen) return;
    const params = useMod ? buildSkin(slot) : buildParams(slot);
    if (useMod) { c.skinBox = params; c.skinUri = slot.uri; }
    c.el.appendChild(params);
    c.extra = [params];
  }

  // refresh just one card (bypass/file echoes)
  function touchCard(slot) {
    const c = cards.get(slot.label);
    refreshGraph();
    if (c && c.slot === slot && !st.reorder) updateCard(c, slot, c.idxNum);
    else scheduleRender();
  }
  // true when the card order in the DOM no longer matches the sorted slots
  function orderChanged() {
    const { list } = displaySlots(), kids = [...$("chain").children].filter((k) => k.classList.contains("slot"));
    return list.length !== kids.length || list.some((sl, i) => cards.get(sl.label)?.el !== kids[i]);
  }

  function renderChain() {
    const chain = $("chain");
    const { list, nSig } = displaySlots();
    if (st.popup && !st.slots.has(st.popup)) { st.popup = null; document.body.classList.remove("popup-open"); }
    refreshGraph();
    for (const [label, c] of cards) {
      if (st.slots.get(label) !== c.slot) { c.el.remove(); cards.delete(label); }   // removed or re-added
    }
    if (list.length === 0) { chain.innerHTML = '<div class="empty">No slots</div>'; return; }
    chain.querySelectorAll(":scope > .empty").forEach((n) => n.remove());
    const want = [];
    list.forEach((slot, idx) => {
      let c = cards.get(slot.label);
      if (!c) { c = createCard(slot); cards.set(slot.label, c); }
      updateCard(c, slot, idx < nSig ? idx : -1);                                    // the group without signal ports is not numbered
      if (idx === nSig && nSig < list.length) {                                       // a heading between the two groups
        let sep = chain.querySelector(":scope > .chain-sep");
        if (!sep) { sep = document.createElement("div"); sep.className = "chain-sep"; sep.textContent = "No signal ports"; }
        want.push(sep);
      }
      want.push(c.el);
    });
    if (nSig >= list.length) chain.querySelectorAll(":scope > .chain-sep").forEach((n) => n.remove());
    want.forEach((el, i) => { if (chain.children[i] !== el) chain.insertBefore(el, chain.children[i] || null); });   // reorder only if needed
  }

  // move list[from] to index `to`; the sorted (x,y) coordinates stay in place and are
  // re-assigned in the new order, so only the slots whose position changed are sent.
  function reorderSlots(list, from, to) {
    if (from === to || to < 0 || to >= list.length) return;
    const coords = list.map((s) => [s.x, s.y]);
    const next = list.slice();
    next.splice(to, 0, next.splice(from, 1)[0]);
    next.forEach((s, i) => {
      const [x, y] = coords[i];
      if (s.x !== x || s.y !== y) { s.x = x; s.y = y; effectPosition(s.label, x, y); }
    });
    scheduleRender();
  }

  // once a drag is active, stop the page from scrolling under the finger
  document.addEventListener("touchmove", (ev) => { if (st.reorder && ev.cancelable) ev.preventDefault(); }, { passive: false });
  // drag by the ⠿ handle (pointer events -> mouse + touch)
  function startDrag(e, card, list, from, bounds = [0, list.length - 1]) {
    e.preventDefault();
    const grip = e.currentTarget;
    const cards = Array.from($("chain").children).filter((k) => k.classList.contains("slot"));
    const rects = cards.map((c) => c.getBoundingClientRect());
    const startY = e.clientY;
    let to = from;
    st.reorder = true;
    card.classList.add("dragging");
    grip.setPointerCapture(e.pointerId);

    const GAP = 8, H = rects[from].height + GAP;
    const chain = $("chain");
    chain.classList.add("sorting");
    const shiftOthers = () => cards.forEach((c, i) => {
      let d = 0;
      if (to > from && i > from && i <= to) d = -H;
      if (to < from && i >= to && i < from) d = H;
      if (i !== from) c.style.transform = d ? `translateY(${d}px)` : "";
    });
    // where the dragged card rests once dropped (heights of cards may differ)
    const restOffset = () => to > from ? rects[to].bottom - rects[from].height - rects[from].top
                          : to < from ? rects[to].top - rects[from].top : 0;
    // rects are page-relative from drag start; scrolling during the drag counts as movement
    const scroll0 = window.scrollY;
    let lastY = e.clientY, raf = 0;
    const update = () => {
      const dy = (lastY - startY) + (window.scrollY - scroll0);
      card.style.transform = `translateY(${dy}px)`;
      const mid = rects[from].top + rects[from].height / 2 + dy;
      to = from;
      rects.forEach((r, i) => {
        if (i < from && mid < r.top + r.height / 2) to = Math.min(to, i);
        if (i > from && mid > r.top + r.height / 2) to = Math.max(to, i);
      });
      to = Math.max(bounds[0], Math.min(bounds[1], to));
      shiftOthers();
    };
    const move = (ev) => { lastY = ev.clientY; update(); };
    // auto-scroll when the pointer is near the top/bottom edge
    const EDGE = 90, MAX = 18;
    const tick = () => {
      const h = window.innerHeight;
      let v = 0;
      if (lastY < EDGE) v = -MAX * (1 - Math.max(lastY, 0) / EDGE);
      else if (lastY > h - EDGE) v = MAX * (1 - Math.max(h - lastY, 0) / EDGE);
      if (v) { window.scrollBy(0, v); update(); }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    const finish = (cancel) => {
      chain.classList.remove("sorting");
      cards.forEach((c) => { c.style.transform = ""; c.classList.remove("settling"); });
      card.classList.remove("dragging");
      st.reorder = false;
      if (!cancel) reorderSlots(list, from, to);
      if (st.renderPending) { st.renderPending = false; scheduleRender(); }
    };
    const end = (ev) => {
      cancelAnimationFrame(raf);
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", end);
      grip.removeEventListener("pointercancel", end);
      if (ev.type === "pointercancel") return finish(true);
      // glide the dragged card into its slot, then commit
      card.classList.add("settling");
      card.style.transform = `translateY(${restOffset()}px)`;
      setTimeout(() => finish(false), 190);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", end);
    grip.addEventListener("pointercancel", end);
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
    if (bipolar) el.querySelector(".mbar").style.setProperty("--zero", (zero * 100).toFixed(1) + "%");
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

  // ---------- file chooser (GET /files/list, POST /files/upload/, then patch_set) ----------
  // the dirs MOD knows how to list (webserver.FilesList); other fileTypes are skipped
  const KNOWN_FILETYPES = ["audioloop","audiorecording","audiosample","audiotrack","cabsim","h2drumkit","ir",
                           "midiclip","midisong","sf2","sfz","aidadspmodel","nammodel","easyspinprog"];
  const fpick = $("filepick"), fpList = $("fp-list"), fpSearch = $("fp-search");
  let fpTarget = null, fpFiles = [];

  function knownTypes(f) { return f.fileTypes.filter((t) => KNOWN_FILETYPES.includes(t)); }

  async function loadFiles() {
    const types = knownTypes(fpTarget.f);
    if (!types.length) { fpFiles = []; return; }
    try { fpFiles = (await apiGet("/files/list", { types: types.join(",") })).files || []; }
    catch (e) { log(`files/list: ${e.message}`); fpFiles = []; }
  }
  function renderFiles() {
    const q = fpSearch.value.trim().toLowerCase();
    fpList.innerHTML = "";
    const items = fpFiles.filter((x) => !q || `${x.dirname} ${x.basename}`.toLowerCase().includes(q));
    if (!items.length) { fpList.innerHTML = '<div class="empty">No files. Press “Upload”</div>'; return; }
    for (const x of items) {
      const row = document.createElement("div");
      row.className = "pk-item";
      row.innerHTML = '<div><div class="pk-name"></div><div class="pk-sub"></div></div>';
      row.querySelector(".pk-name").textContent = x.basename;
      row.querySelector(".pk-sub").textContent = x.dirname || "";
      if (x.fullname === fpTarget.f.value) row.style.outline = "2px solid var(--accent)";
      row.addEventListener("click", () => chooseFile(x.fullname));
      fpList.appendChild(row);
    }
  }
  async function openFilePicker(slot, f) {
    fpTarget = { slot, f };
    fpSearch.value = "";
    fpick.classList.add("show");
    fpList.innerHTML = '<div class="empty">Loading…</div>';
    await loadFiles();
    renderFiles();
  }
  function closeFilePicker() { fpick.classList.remove("show"); fpTarget = null; }
  function chooseFile(path) {
    const { slot, f } = fpTarget;
    f.value = path; slot.fileValues.set(f.uri, path);      // optimistic; MOD echoes patch_set
    effectPatchSet(slot.label, f.uri, path);
    log(`patch_set ${slot.label} ${path.split("/").pop()}`);
    closeFilePicker();
    scheduleRender();
  }
  async function uploadFile(file) {
    const types = knownTypes(fpTarget.f);
    const ext = (file.name.match(/\.[^.]+$/) || [""])[0].toLowerCase();
    const byExt = { ".nam": "nammodel", ".aidax": "aidadspmodel", ".sf2": "sf2", ".sfz": "sfz" };
    const filetype = byExt[ext] && types.includes(byExt[ext]) ? byExt[ext] : types[0];
    if (!filetype) { log("no known file type for this parameter"); return; }
    try {
      const r = await fetch(`${st.base}/files/upload/`, {
        method: "POST", body: file,
        headers: { "X-Upload-Config": encodeURIComponent(JSON.stringify({ filename: file.name, filetype })) },
      });
      const j = await r.json();
      log(`upload ${file.name}: ok=${j.ok} -> ${j.result ? j.result.basename : "?"}`);
      if (j.ok && j.result) { await loadFiles(); renderFiles(); }
    } catch (e) { log(`upload failed: ${e.message}`); }
  }
  $("fp-upload").addEventListener("click", () => $("fp-input").click());
  $("fp-input").addEventListener("change", (e) => { const f = e.target.files[0]; e.target.value = ""; if (f && fpTarget) uploadFile(f); });
  $("fp-close").addEventListener("click", closeFilePicker);
  fpSearch.addEventListener("input", renderFiles);

  // ---------- add plugin ----------
  // Label and coordinates follow Rack._generate_label / GridLayoutManager.get_insertion_coords
  // (append to the end of the chain: right of the last slot, same row).
  const BASE_X = 150, BASE_Y = 100, X_STEP = 500, X_MIN_SPACING = 70;

  function labelFromUri(uri) {                       // PluginSlot._label_from_uri
    const path = uri.split("#")[0].replace(/\/+$/, "");
    return path.split("/").pop().replace(/[# -]/g, "_");
  }
  function newLabel(uri) {                           // Rack._generate_label
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let uid = "";
    for (let i = 0; i < 8; i++) uid += alphabet[Math.floor(Math.random() * alphabet.length)];
    return `${labelFromUri(uri)}_${uid}`;
  }
  function appendCoords() {
    const list = orderedSlots();
    if (list.length === 0) return [BASE_X, BASE_Y];
    const last = list[list.length - 1];
    return [last.x + X_STEP + X_MIN_SPACING, last.y];
  }

  const waitSlot = async (label, ms = 4000) => {
    for (let t0 = Date.now(); Date.now() - t0 < ms; ) { if (st.slots.has(label)) return st.slots.get(label); await new Promise((r) => setTimeout(r, 80)); }
    return null;
  };
  // put the freshly added slot next to `anchor` (positions are swapped among the existing ones)
  async function placeNear(label, anchorLabel, where) {
    if (!(await waitSlot(label))) return false;
    const list = orderedSlots();
    const from = list.findIndex((s) => s.label === label), a = list.findIndex((s) => s.label === anchorLabel);
    if (from < 0 || a < 0) return true;
    reorderSlots(list, from, where === "before" ? a : a + 1);
    return true;
  }
  async function addPlugin(uri) {
    const label = newLabel(uri);
    const [x, y] = appendCoords();
    const target = st.pickTarget;
    closePicker();
    try {
      const res = await effectAdd(label, uri, x, y);
      if (target && res && res.valid !== false) {
        const ok = await placeNear(label, target.label, target.where === "before" ? "before" : "after");
        if (ok && target.where === "replace") { await effectRemove(target.label); log(`replace ${target.label} -> ${label}`); }
      }
      log(`add ${label}: valid=${res && res.valid} ${res && res.name ? res.name : ""}`);   // MOD then broadcasts `add` over WS
      // safety net: if the `add` event never arrived, resync by reconnecting (MOD replays all plugins)
      setTimeout(() => {
        if (res && res.valid !== false && !st.slots.has(label)) { log(`add ${label}: no event received, resyncing`); connect(); }
      }, 1500);
    } catch (e) { log(`add ${label} failed: ${e.message}`); }
  }

  const picker = $("picker"), pkList = $("pk-list"), pkSearch = $("pk-search");
  function catText(e) { return Array.isArray(e.category) ? e.category.join(", ") : (e.category || ""); }

  function renderPicker() {
    const q = pkSearch.value.trim().toLowerCase();
    pkList.innerHTML = "";
    if (!st.catalog) { pkList.innerHTML = '<div class="empty">Loading…</div>'; return; }
    const items = st.catalog
      .filter(e => !q || `${e.name} ${e.brand} ${catText(e)}`.toLowerCase().includes(q))
      .sort((a, b) => {
        const oa = st.allowed && !st.allowed.has(a.uri), ob = st.allowed && !st.allowed.has(b.uri);   // allowed ones first
        return (oa - ob) || a.name.localeCompare(b.name);
      });
    if (items.length === 0) { pkList.innerHTML = '<div class="empty">Nothing found</div>'; return; }
    for (const e of items) {
      const row = document.createElement("div");
      row.className = "pk-item";
      row.innerHTML = '<img loading="lazy" alt=""><div><div class="pk-name"></div><div class="pk-sub"></div></div>';
      row.querySelector("img").src = effectImageUrl(e.uri);
      row.querySelector("img").onerror = (ev) => { ev.target.style.visibility = "hidden"; };
      row.querySelector(".pk-name").textContent = e.name;
      row.querySelector(".pk-sub").textContent = [e.brand, catText(e)].filter(Boolean).join(" · ");
      if (st.allowed && !st.allowed.has(e.uri)) {            // the router would drop it right after adding
        row.classList.add("off");
        row.title = "Not in the router whitelist";
        row.insertAdjacentHTML("beforeend", '<span class="pk-tag">not whitelisted</span>');
      } else row.addEventListener("click", () => addPlugin(e.uri));
      pkList.appendChild(row);
    }
  }
  async function openPicker(target) {
    picker.classList.add("show");
    st.pickTarget = target && target.label ? target : null;
    pkSearch.value = "";
    renderPicker();
    if (!st.catalog) {
      try { st.catalog = await effectList(); }
      catch (e) { log(`effect/list: ${e.message}`); st.catalog = []; }
      renderPicker();
    }
    pkSearch.focus();
  }
  function closePicker() { picker.classList.remove("show"); st.pickTarget = null; }

  $("add").addEventListener("click", () => openPicker(null));

  // ---------- slot action menu (long press on a header) ----------
  let presetsFor = null;
  const ctx = $("ctxmenu"), ctxSheet = $("ctxsheet");
  const closeSlotMenu = () => { ctx.classList.remove("show"); presetsFor = null; };
  function openSlotMenu(slot) {
    ctxSheet.innerHTML = "";
    const ttl = document.createElement("div"); ttl.className = "ttl"; ttl.textContent = slot.name || slot.label; ctxSheet.appendChild(ttl);
    const item = (text, fn, cls, parent = ctxSheet) => {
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
    const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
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
  const TR = { bpm: [20, 280], bpb: [1, 16] };
  let trEls = null;
  function syncTransportSheet() {                                                  // MOD does not echo transport changes back to the sender, so the chip is updated here
    const t = st.transport; if (!t) return;
    $("s-bpm").textContent = `${t.rolling ? "▶" : "■"} ${t.bpm.toFixed(1)} BPM · ${t.bpb}/4`;
    if (!trEls) return;
    trEls.play.textContent = st.transport.rolling ? "■ Stop" : "▶ Play";
    if (document.activeElement !== trEls.bpm) trEls.bpm.value = st.transport.bpm.toFixed(1);
    trEls.bpb.textContent = `${st.transport.bpb} / 4`;
  }
  function openTransport() {
    if (!st.transport) return;
    ctxSheet.innerHTML = "";
    const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e; };
    const row = (...kids) => { const r = mk("div", "tr-row"); kids.forEach((k) => r.appendChild(k)); ctxSheet.appendChild(r); return r; };
    ctxSheet.appendChild(mk("div", "ttl", "Transport"));
    const play = mk("button", "", ""); play.addEventListener("click", () => { const r = !st.transport.rolling; st.transport.rolling = r; wsSend(`transport-rolling ${r ? 1 : 0}`); syncTransportSheet(); });
    row(play);
    const setBpm = (v) => { v = Math.min(TR.bpm[1], Math.max(TR.bpm[0], Math.round(v * 10) / 10)); if (!isFinite(v)) return; st.transport.bpm = v; wsSend(`transport-bpm ${v}`); syncTransportSheet(); };
    const bpm = mk("input", "tr-in"); bpm.type = "number"; bpm.step = "0.1"; bpm.min = TR.bpm[0]; bpm.max = TR.bpm[1]; bpm.inputMode = "decimal";
    bpm.addEventListener("change", () => setBpm(parseFloat(bpm.value)));
    const bm = mk("button", "", "−"), bp = mk("button", "", "+");
    bm.addEventListener("click", () => setBpm(st.transport.bpm - 1)); bp.addEventListener("click", () => setBpm(st.transport.bpm + 1));
    const lb = mk("span", "tr-lb", "BPM"); row(lb, bm, bpm, bp);
    const setBpb = (v) => { v = Math.min(TR.bpb[1], Math.max(TR.bpb[0], v)); st.transport.bpb = v; wsSend(`transport-bpb ${v}`); syncTransportSheet(); };
    const bpb = mk("span", "tr-val"), sm = mk("button", "", "−"), sp = mk("button", "", "+");
    sm.addEventListener("click", () => setBpb(st.transport.bpb - 1)); sp.addEventListener("click", () => setBpb(st.transport.bpb + 1));
    row(mk("span", "tr-lb", "Beats"), sm, bpb, sp);
    const cl = mk("button", "cancel", "✕ Close"); cl.addEventListener("click", closeSlotMenu); ctxSheet.appendChild(cl);
    trEls = { play, bpm, bpb }; syncTransportSheet();
    ctx.classList.add("show");
  }
  $("s-bpm").addEventListener("click", openTransport);
  ctx.addEventListener("click", (e) => { if (e.target === ctx) closeSlotMenu(); });
  $("pk-close").addEventListener("click", closePicker);
  pkSearch.addEventListener("input", renderPicker);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") { closePopup(); setLog(false); setGraph(false); closeSlotMenu(); closePicker(); closeFilePicker(); } });

  // ---------- views: our rack view / the official MOD UI (same origin through serve.py) ----------
  function setView(v) {
    document.body.dataset.view = v;
    document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("on", b.dataset.view === v));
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
  $("tabs").addEventListener("click", (e) => { if (e.target.dataset.view) setView(e.target.dataset.view); });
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
        if (picker.classList.contains("show")) renderPicker();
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
