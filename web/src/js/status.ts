// The status chips of the footer (CPU, Xruns, RAM, system, clock / transport) and the stats-like WS events that feed them
// (stats / sys_stats / transport / preset). Moved out of main.ts as it was.
// createStatus({ st, $, log, presetChanged, syncTransportSheet }) -> { updateStats }

export function createStatus({ st, $, log, presetChanged, syncTransportSheet }) {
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

  return { updateStats };
}
