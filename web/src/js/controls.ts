// Interactive controls of the standard view: rotary knob, slider, switch, trigger, list and patch parameters.
// createControls({ st, effectParamSet, wsSend }) -> { makeControl, makeKnob, makeSlider, makeProp }
// A control `c` is built by model.js (applyMeta); the widgets set c.redraw so incoming values update them in place.

import type { Control } from "../core/types.ts";
import { fmtUnit, parseTyped } from "./units.ts";

export const SEND_THROTTLE_MS = 40;
export const ARC_START = -135, ARC_END = 135;

export function polar(cx, cy, r, deg) {
  const a = (deg - 90) * Math.PI / 180;
  return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
}
export function arcPath(cx, cy, r, from, to) {
  const [x1, y1] = polar(cx, cy, r, from), [x2, y2] = polar(cx, cy, r, to);
  const large = (to - from) > 180 ? 1 : 0;
  return `M ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2}`;
}

export const hasDef = (c) => Number.isFinite(c.def) && c.def >= c.min && c.def <= c.max;

// value <-> 0..1 position (logarithmic ports are log-scaled, integers are rounded, results stay inside min..max)
export function valueMap(c) {
  const span = c.max - c.min;
  const clamp01 = (t) => Math.min(1, Math.max(0, t));
  const toT = (v) => span === 0 ? 0 : c.log ? Math.log(v / c.min) / Math.log(c.max / c.min) : (v - c.min) / span;
  const fromT = (t) => {
    t = clamp01(t);
    let v = c.log ? c.min * Math.pow(c.max / c.min, t) : c.min + t * span;
    if (c.integer) v = Math.round(v);
    return Math.min(c.max, Math.max(c.min, v));
  };
  return { span, clamp01, toT, fromT };
}

export function createControls({ st, effectParamSet, wsSend }) {
  // tap the value to type a number; returns nothing, calls apply(v) with the clamped value
  function editValue(valEl, c, apply) {
    valEl.style.cursor = "text";
    valEl.addEventListener("pointerdown", (e) => e.stopPropagation());
    valEl.addEventListener("click", () => {
      if (valEl.querySelector("input")) return;
      const inp = document.createElement("input");
      inp.type = "text"; inp.inputMode = c.unit === "note" ? "text" : "decimal"; inp.value = String(+c.value.toFixed(c.integer ? 0 : 4)); inp.placeholder = c.unit || "";
      inp.style.cssText = "width:6.5em;text-align:center;background:#000;color:#fff;border:1px solid var(--accent);border-radius:6px;padding:2px";
      let done = false;
      const fin = (ok) => {
        if (done) return; done = true;
        const v = parseTyped(inp.value, c);
        inp.remove(); valEl.textContent = "";
        if (ok && Number.isFinite(v)) apply(Math.min(c.max, Math.max(c.min, c.integer ? Math.round(v) : v)));
        else c.redraw && c.redraw();
      };
      inp.addEventListener("keydown", (e) => { if (e.key === "Enter") fin(true); else if (e.key === "Escape") fin(false); });
      inp.addEventListener("blur", () => fin(true));
      valEl.textContent = ""; valEl.appendChild(inp); inp.focus(); inp.select();
    });
  }

  function makeKnob(slot, c) {
    const key = `${slot.label}/${c.symbol}`;
    const el = document.createElement("div");
    el.className = "knob";
    el.innerHTML = `
      <svg viewBox="0 0 84 84">
        <defs><radialGradient id="kcap" cx="40%" cy="35%" r="70%"><stop offset="0" stop-color="#5a606a"></stop><stop offset="1" stop-color="#2b2e34"></stop></radialGradient></defs>
        <circle class="cap" cx="42" cy="42" r="27" fill="rgba(0,0,0,0.45)" stroke="rgba(255,255,255,0.12)"></circle>
        <path class="track" fill="none" stroke="rgba(255,255,255,0.28)" stroke-width="7" stroke-linecap="round"></path>
        <path class="fill" fill="none" stroke="var(--accent)" stroke-width="7" stroke-linecap="round"></path>
        <line class="pointer" stroke="#eee" stroke-width="3" stroke-linecap="round"></line>
      </svg>
      <div class="kval"></div>
      <div class="kname"></div>`;
    el.querySelector(".kname").textContent = c.name;
    const cx = 42, cy = 42, r = 34;
    const track = el.querySelector(".track"), fill = el.querySelector(".fill"), ptr = el.querySelector(".pointer");
    track.setAttribute("d", arcPath(cx, cy, r, ARC_START, ARC_END));
    const { clamp01, toT, fromT } = valueMap(c);      // value <-> 0..1 position on the arc (log ports are log-scaled, as in the MOD UI)

    function draw() {
      const t = clamp01(toT(c.value));
      const ang = ARC_START + t * (ARC_END - ARC_START);
      fill.setAttribute("d", t > 0 ? arcPath(cx, cy, r, ARC_START, ang) : "");
      const [x1, y1] = polar(cx, cy, 14, ang), [x2, y2] = polar(cx, cy, r - 6, ang);
      ptr.setAttribute("x1", x1); ptr.setAttribute("y1", y1);
      ptr.setAttribute("x2", x2); ptr.setAttribute("y2", y2);
      el.querySelector(".kval").textContent = fmtUnit(c);
    }

    const emit = (v) => c.send ? c.send(v) : effectParamSet(slot.label, c.symbol, v);     // patch parameters send patch_set instead of param_set
    let lastSentAt = 0;
    function setValue(v, force = false) {
      c.value = c.integer ? Math.round(Math.min(c.max, Math.max(c.min, v))) : Math.min(c.max, Math.max(c.min, v));
      draw();
      const now = Date.now();
      if (!force && now - lastSentAt < SEND_THROTTLE_MS) return;
      lastSentAt = now;
      emit(c.value);
    }

    // vertical drag: 200px = full range; Shift = fine.
    // Like MOD's own knobs, a touch on the knob FACE is taken by the knob at once (no hold delay, the page does not
    // scroll under it). Touches on the label / value text and in the gaps between knobs still scroll the page.
    let startY = 0, startVal = 0, dragging = false, pid = 0, lastY = 0;
    const engage = () => {
      dragging = true; startY = lastY; startVal = c.value; st.dragging = key;
      el.classList.add("active");
      try { el.setPointerCapture(pid); } catch (e) {}
    };
    el.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch" && !(e.target as Element).closest("svg")) return;      // text / gaps: let the page scroll
      pid = e.pointerId; lastY = e.clientY;
      engage();
    });
    el.addEventListener("pointermove", (e) => {
      lastY = e.clientY;
      if (!dragging) return;
      const scale = e.shiftKey ? 0.1 : 1;
      setValue(fromT(toT(startVal) + ((startY - e.clientY) / 200) * scale));
    });
    // the face has touch-action:none, so the browser does not scroll; this also covers older engines
    el.addEventListener("touchmove", (e) => { if (dragging && e.cancelable) e.preventDefault(); }, { passive: false });
    let lastTap = 0;
    const end = () => {
      if (dragging) {
        if (Math.abs(lastY - startY) < 4) {            // a tap: two quick taps reset to the default (when the plugin has one)
          const now = Date.now();
          if (hasDef(c) && now - lastTap < 400) { lastTap = 0; setValue(c.def, true); }
          else lastTap = now;
        } else lastTap = 0;
        emit(c.value);   // final value
      }
      dragging = false; st.dragging = null;
      el.classList.remove("active");
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);

    c.redraw = draw;           // lets WS echoes update the knob in place
    editValue(el.querySelector(".kval"), c, (v) => setValue(v, true));
    draw();
    return el;
  }

  function ctlShell(c, wide) {
    const el = document.createElement("div");
    el.className = "ctl" + (wide ? " wide" : "");
    el.innerHTML = '<div class="kval"></div><div class="area"></div><div class="kname"></div>';
    el.querySelector(".kname").textContent = c.name;
    return el;
  }

  // on/off switch (properties: toggled)
  function makeToggle(slot, c) {
    const el = ctlShell(c, false), b = document.createElement("button");
    b.className = "tgl";
    el.querySelector(".area").appendChild(b);
    const draw = () => { const on = c.value > c.min; b.classList.toggle("on", on); el.querySelector(".kval").textContent = on ? "ON" : "OFF"; };
    b.addEventListener("click", () => { c.value = c.value > c.min ? c.min : c.max; draw(); effectParamSet(slot.label, c.symbol, c.value); });
    c.redraw = draw; draw();
    return el;
  }

  // momentary button (properties: trigger): max while pressed, min on release
  function makeTrigger(slot, c) {
    const el = ctlShell(c, false), b = document.createElement("button");
    b.className = "trg";
    el.querySelector(".area").appendChild(b);
    const set = (v) => { c.value = v; effectParamSet(slot.label, c.symbol, v); };
    b.addEventListener("pointerdown", () => set(c.max));
    for (const ev of ["pointerup", "pointercancel", "pointerleave"]) b.addEventListener(ev, () => { if (c.value !== c.min) set(c.min); });
    c.redraw = () => {};
    return el;
  }

  // choice list (properties: enumeration / scalePoints)
  function makeEnum(slot, c) {
    const el = ctlShell(c, true), sel = document.createElement("select");
    sel.className = "sel";
    for (const pt of c.points) {
      const o = document.createElement("option");
      o.value = String(pt.value); o.textContent = pt.label;
      sel.appendChild(o);
    }
    el.querySelector(".area").appendChild(sel);
    const draw = () => {
      let best = c.points[0], d = Infinity;                 // nearest scale point to the current value
      for (const pt of c.points) { const dd = Math.abs(pt.value - c.value); if (dd < d) { d = dd; best = pt; } }
      sel.value = String(best.value);
    };
    sel.addEventListener("change", () => { c.value = Number(sel.value); effectParamSet(slot.label, c.symbol, c.value); });
    c.redraw = draw; draw();
    return el;
  }

  function makeControl(slot, c) {
    switch (c.kind) {
      case "toggle": return makeToggle(slot, c);
      case "trigger": return makeTrigger(slot, c);
      case "enum": return makeEnum(slot, c);
      default: return st.sliders ? makeSlider(slot, c) : makeKnob(slot, c);
    }
  }
  // a horizontal slider instead of a knob (same value mapping: log ports are log-scaled, integers are rounded)
  function makeSlider(slot, c) {
    const key = `${slot.label}/${c.symbol}`, direct = c.integer && !c.log && c.max > c.min, N = direct ? Math.round(c.max - c.min) : 1000;   // integers: one step per value, so the thumb snaps ("ticks")
    const el = document.createElement("div"); el.className = "slide";
    el.innerHTML = '<div class="sname"></div><div class="sval"></div><input type="range" min="0" max="' + N + '" step="1">';
    el.querySelector(".sname").textContent = c.name;
    const inp = el.querySelector("input"), sval = el.querySelector(".sval");
    const { clamp01, toT, fromT } = valueMap(c);
    const emit = (v) => c.send ? c.send(v) : effectParamSet(slot.label, c.symbol, v);
    const pos = () => direct ? Math.round(c.value - c.min) : Math.round(clamp01(toT(c.value)) * N), val = () => direct ? c.min + Number(inp.value) : fromT(Number(inp.value) / N);
    const draw = () => { inp.value = String(pos()); sval.textContent = fmtUnit(c); };
    let last = 0;
    inp.addEventListener("pointerdown", () => { st.dragging = key; });
    inp.addEventListener("input", () => {
      st.dragging = key; c.value = val(); sval.textContent = fmtUnit(c);
      const now = Date.now(); if (now - last < SEND_THROTTLE_MS) return; last = now; emit(c.value);
    });
    inp.addEventListener("change", () => { emit(c.value); st.dragging = null; });
    c.redraw = draw; draw();
    const setTo = (v) => { c.value = v; draw(); emit(c.value); };
    editValue(sval, c, setTo);
    if (hasDef(c)) el.querySelector(".sname").addEventListener("dblclick", () => setTo(c.def));     // double-tap the name = default
    return el;
  }

  // a writable patch parameter that is not a file: a text area, a number or a switch; sent as patch_set
  function makeProp(slot, pr) {
    const row = document.createElement("div"); row.className = "proprow";
    const lbl = document.createElement("div"); lbl.className = "fl"; lbl.textContent = pr.name; row.appendChild(lbl);
    const send = (v) => { pr.value = v; if (!slot.demo) wsSend(`patch_set /graph/${slot.label} ${pr.uri} ${pr.tchar} ${v}`); (slot.patchValues ||= new Map()).set(pr.uri, [pr.tchar, String(v)]); };
    let el;
    if (pr.kind === "text") {
      el = document.createElement("textarea"); el.rows = 4; el.spellcheck = false;
      let t = 0; el.addEventListener("input", () => { clearTimeout(t); t = setTimeout(() => send(el.value), 400); });
      el.addEventListener("blur", () => { clearTimeout(t); if (el.value !== pr.value) send(el.value); });
      pr.sync = () => { if (document.activeElement !== el) el.value = pr.value; };
    } else if (pr.kind === "bool") {
      el = document.createElement("input"); el.type = "checkbox";
      el.addEventListener("change", () => send(el.checked ? 1 : 0));
      pr.sync = () => { el.checked = Number(pr.value) > 0 || pr.value === "true"; };
    } else {                                                                          // numbers are knobs, like the ordinary controls
      const c: Control = { symbol: pr.uri, name: pr.name, kind: "knob", points: [], group: "", inPanel: true, integer: pr.kind === "int", log: false, def: NaN,   // no default: hasDef() is false
                             min: Number(pr.min), max: Number(pr.max), value: Number(pr.value), unit: pr.unit, send };
      if (!(c.max > c.min)) { c.min = 0; c.max = Math.max(1, c.value * 2); }
      const knob = st.sliders ? makeSlider(slot, c) : makeKnob(slot, c);
      pr.sync = () => { if (st.dragging !== `${slot.label}/${pr.uri}`) { c.value = Number(pr.value); c.redraw(); } };
      return knob;
    }
    pr.sync(); row.appendChild(el);
    return row;
  }

  return { makeControl, makeKnob, makeSlider, makeProp };
}
