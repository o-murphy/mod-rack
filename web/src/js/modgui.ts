// The MOD GUI (modgui) skins in isolated iframes. The official modgui engine needs jQuery 1.9, a global `desktop` and its own CSS, so
// each expanded slot gets modgui-embed.html in an iframe and we talk to it by postMessage. main.ts keeps the single MOD websocket:
// host events are forwarded down (postSkin), control changes come back up and are sent to MOD here. Moved out of main.ts as it was.
// createModgui({ st, $, log, prefSave, effectBypass, effectParamSet, wsSend, touchCard }) -> { hasModgui, wantsModSkin, postSkin, skinMaxH, buildSkin }

export function createModgui({ st, $, log, prefSave, effectBypass, effectParamSet, wsSend, touchCard }) {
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

  return { hasModgui, wantsModSkin, postSkin, skinMaxH, buildSkin };
}
