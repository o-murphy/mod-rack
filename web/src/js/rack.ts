// The rack: the plugin cards (one per slot, kept in `cards` and updated in place), the render loop, expand / collapse with the
// Rack-style slide, the popup dialog, header long-press menu, grip drag-reorder and slot removal. Moved out of main.ts as it was
// (same DOM, same CSS); what it needs from the rest of the client is passed in.
// createRack({ st, $, log, prefSave, ... }) -> { cards, scheduleRender, saveOpen, removeSlot, clearAll, closePopup, touchCard,
//                                               orderChanged, reorderSlots }

import type { Card } from "./ui-types.ts";

export function createRack({ st, $, log, prefSave, effectRemove, effectBypass, effectPosition, effectImageUrl, railRO, scheduleRail,
                             refreshGraph, openSlotMenu, hasSignalPorts, wantsModSkin, buildSkin, buildParams, postSkin, skinMaxH, displaySlots, jacks }) {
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
    const c: Card = { el, slot, sig: "", extra: [], tinted: false,
                idx: el.querySelector(".idx"), lbl: el.querySelector(".lbl"), sub: el.querySelector(".sub"),
                byp: el.querySelector(".bypass"), img: el.querySelector(".thumb") };

    const applyTint = () => {
      const tint = st.colors.get(slot.uri);
      if (tint) {
        el.style.background = tint; c.tinted = true; refreshGraph();
        const hs = /hsl\((\d+) (\d+)%/.exec(tint); if (hs) { el.style.setProperty("--h", hs[1]); el.style.setProperty("--s", hs[2]); }   // the rack style uses the hue as an identification strip
      }
    };
    c.applyTint = applyTint;
    c.img.onerror = () => { c.img.style.visibility = "hidden"; };
    const onImageLoad = () => {
      if (!st.colors.has(slot.uri)) { const t = dominantTint(c.img); if (t) st.colors.set(slot.uri, t); }
      applyTint();
    };
    c.img.onload = onImageLoad;
    c.img.src = effectImageUrl(slot.uri);                    // set once per card
    if (c.img.complete && c.img.naturalWidth) onImageLoad();
    applyTint();

    el.querySelector(".grip").addEventListener("pointerdown", (e: PointerEvent) => {
      const grip = e.currentTarget as HTMLElement, pid = e.pointerId;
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
    headEl.addEventListener("pointerdown", (e: PointerEvent) => {
      if ((e.target as Element).closest(".grip, .bypass") || (e.pointerType === "mouse" && e.button !== 0)) return;
      lpX = e.clientX; lpY = e.clientY;
      lpCancel();
      lpTimer = setTimeout(() => { lpTimer = 0; c.lpAt = Date.now(); if (navigator.vibrate) navigator.vibrate(15); openSlotMenu(slot); }, 500);
    });
    headEl.addEventListener("pointermove", (e: PointerEvent) => { if (lpTimer && Math.hypot(e.clientX - lpX, e.clientY - lpY) > 8) lpCancel(); });
    ["pointerup", "pointercancel", "pointerleave"].forEach((n) => headEl.addEventListener(n, lpCancel));
    headEl.addEventListener("contextmenu", (e: MouseEvent) => {
      e.preventDefault();
      if ((e.target as Element).closest(".grip")) return;
      lpCancel(); c.lpAt = Date.now(); openSlotMenu(slot);
    });
    el.querySelector(".head").addEventListener("click", (e: MouseEvent) => {
      if (c.lpAt && Date.now() - c.lpAt < 700) return;      // the click that ends a long press
      const t = e.target as HTMLElement;
      if (t.classList.contains("grip")) return;
      if (t.classList.contains("bypass")) {
        const next = !slot.bypassed;
        slot.bypassed = next;            // optimistic; MOD echoes param_set :bypass
        effectBypass(slot.label, next);
        postSkin(slot, { type: "param", symbol: ":bypass", value: next ? 1 : 0 });
        updateCard(c, slot, c.idxNum);   // only this button changes
        return;
      }
      if (st.jacks) return;                                        // Jacks keeps every plate collapsed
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

  // Rack style: the parameter panel slides open / shut (the same 280 ms ease as in the prerender). The panel is built / removed
  // synchronously, so this only animates the node: height + padding + fade, then the inline styles are dropped again.
  // The link rail follows through its ResizeObserver. No animation in the plain card style, with reduced motion or in popups.
  const SLIDE_MS = 280;
  const canSlide = (n: HTMLElement, slot) => document.body.classList.contains("rackstyle") && typeof n.animate === "function"
    && st.popup !== slot.label && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  function slideIn(n: HTMLElement, slot) {
    if (!canSlide(n, slot)) return;
    const h = n.offsetHeight;
    n.style.overflow = "hidden"; n.style.boxSizing = "border-box";           // offsetHeight includes padding + border, so the height keyframe must too
    const a = n.animate([{ height: "0px", paddingTop: "0px", paddingBottom: "0px", opacity: 0 }, { height: h + "px", opacity: 1 }], { duration: SLIDE_MS, easing: "ease" });
    a.onfinish = a.oncancel = () => { n.style.overflow = ""; n.style.boxSizing = ""; };
  }
  function slideOut(nodes: HTMLElement[], slot) {
    for (const n of nodes) {
      if (!n.isConnected || !canSlide(n, slot)) { n.remove(); continue; }
      const h = n.offsetHeight;
      n.style.overflow = "hidden"; n.style.boxSizing = "border-box"; n.style.pointerEvents = "none";
      const a = n.animate([{ height: h + "px", opacity: 1 }, { height: "0px", paddingTop: "0px", paddingBottom: "0px", opacity: 0 }], { duration: SLIDE_MS, easing: "ease", fill: "forwards" });
      a.onfinish = a.oncancel = () => n.remove();
    }
  }

  function updateCard(c, slot, idx) {
    c.idxNum = idx;
    const isOpen = st.open.has(slot.label) && !st.jacks;
    const wasOpen = c.wasOpen; c.wasOpen = isOpen;              // undefined on the first render: a card that appears already open does not animate
    c.el.className = "slot" + (isOpen ? " open" : "") + (st.popup === slot.label ? " popup" : "") + (c.el.classList.contains("dragging") ? " dragging" : "");
    c.idx.textContent = idx >= 0 ? idx + 1 : "";
    // friendly name (from /effect/get); the instance label (e.g. "screcord_13eEV0M0") is only a fallback
    c.lbl.textContent = slot.name || slot.label;
    c.sub.textContent = slot.brand || (slot.name && slot.name !== slot.label ? "" : slot.uri);
    c.byp.hidden = !hasSignalPorts(slot);                        // bypass means nothing for a plugin without audio / MIDI / CV ports (e.g. Notes)
    c.byp.className = "bypass" + (slot.bypassed ? " off" : "");
    c.byp.textContent = slot.bypassed ? "BYP" : "ON";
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
    if (isOpen) c.extra.forEach((n) => n.remove()); else slideOut(c.extra, slot);   // collapsing slides shut, a rebuild while open is instant
    c.extra = [];
    slot.skin = null;
    if (!isOpen) return;
    const params = useMod ? buildSkin(slot) : buildParams(slot);
    if (useMod) { c.skinBox = params; c.skinUri = slot.uri; }
    c.el.appendChild(params);
    c.extra = [params];
    if (wasOpen === false) slideIn(params, slot);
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
    jacks.schedule();
    if (st.jacks) { want.unshift(jacks.hwTop); want.push(jacks.hwBottom); }          // the hardware plates frame the chain in the Jacks view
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
    const cards = (Array.from($("chain").children) as HTMLElement[]).filter((k) => k.classList.contains("slot"));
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

  return { cards, scheduleRender, saveOpen, removeSlot, clearAll, closePopup, touchCard, orderChanged, reorderSlots };
}
