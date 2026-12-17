// The header toolbar and its panels: the log, the graph overlay, and the remembered view toggles
// (links rail, auto-collapse / keep open / popups, Cards / Rack style, Knobs / Sliders). Moved out of main.ts as it was.
// createToolbar({ st, $, prefLoad, prefSave, scheduleRail, renderGraph, scheduleRender, closePopup, saveOpen })
//   -> { log, setLog, setGraph, refreshGraph, closePanels }
import type { ViewMode } from "../core/types.ts";

export function createToolbar({ st, $, prefLoad, prefSave, scheduleRail, renderGraph, scheduleRender, closePopup, saveOpen, scheduleJacks }) {
  const $log = $("log");
  function log(msg) {
    $log.textContent = `${new Date().toLocaleTimeString()}  ${msg}\n` + $log.textContent;
    $log.textContent = $log.textContent.slice(0, 20000);
  }
  const setLog = (open) => { document.body.classList.toggle("log-open", open); if (open) setGraph(false); };
  // ---------- graph: the chain as a snake (left->right, then right->left, ...) ----------
  const setGraph = (open) => { document.body.classList.toggle("graph-open", open); if (open) { document.body.classList.remove("log-open"); refreshGraph(); } };
  function refreshGraph() { scheduleRail(); renderGraph(); scheduleJacks(); }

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
  const showStyleBtn = () => { document.body.classList.toggle("rackstyle", st.rackStyle || !!st.jacks); $("stylebtn").textContent = st.rackStyle ? "Rack" : "Cards"; $("stylebtn").dataset.state = st.rackStyle ? "rack" : "cards"; };
  showStyleBtn();
  $("stylebtn").addEventListener("click", () => { st.rackStyle = !st.rackStyle; prefSave("style", [st.rackStyle]); showStyleBtn(); scheduleRail(); });
  // Jacks: the rack look is forced on while it is active (the Cards / Rack choice is kept and comes back), a popup is closed, the plates stay collapsed (rack.ts)
  st.jacks = prefLoad("jacks", [false])[0] === true;
  const showJacksBtn = () => { document.body.classList.toggle("jacks", st.jacks); $("jacksbtn").classList.toggle("on", st.jacks); showStyleBtn(); };
  showJacksBtn();
  $("jacksbtn").addEventListener("click", () => {
    st.jacks = !st.jacks; prefSave("jacks", [st.jacks]);
    if (st.jacks) closePopup();
    showJacksBtn(); scheduleRender(); scheduleRail(); scheduleJacks();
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

  return { log, setLog, setGraph, refreshGraph };
}
