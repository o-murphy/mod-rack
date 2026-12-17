// The two views (our rack / the official MOD UI iframe) and the zoom of the official UI.
// Moved out of main.ts as it was.
// createViews({ $ }) -> { setView }

import type { Dom } from "./ui-types.ts";

export function createViews({ $ }: { $: Dom }) {
  function setView(v) {
    document.body.dataset.view = v;
    document.querySelectorAll("#tabs button[data-view]").forEach((b: HTMLElement) => b.classList.toggle("on", b.dataset.view === v));
    document.documentElement.style.setProperty("--hdr", document.querySelector("header").offsetHeight + "px");
    document.documentElement.style.setProperty("--ftr", document.querySelector("footer").offsetHeight + "px");
    const fr = $<HTMLIFrameElement>("mod-frame");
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
  $("tabs").addEventListener("click", (e: MouseEvent) => { const v = (e.target as HTMLElement).dataset.view; if (v) setView(v); });
  window.addEventListener("resize", () => setView(document.body.dataset.view || "rack"));

  const saved = (() => { try { return sessionStorage.getItem("view"); } catch (e) { return null; } })();
  return { setView, restore: () => setView(saved || "rack") };
}
