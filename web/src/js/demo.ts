// The tuner demo (?demo=tuner): a synthetic Instrument Tuner slot with simulated output_set events. Uses the plugin's real
// /effect/get metadata and the normal event path, but never talks to MOD. Moved out of main.ts as it was.
// startDemo({ st, applyEvent, scheduleRender })

export function startDemo({ st, applyEvent, scheduleRender }) {
  const DEMO = new URLSearchParams(location.search).get("demo");
  if (DEMO === "tuner") {
    const URI = "http://gareus.org/oss/lv2/tuna#mod", LABEL = "Tuner_demo";
    const STRINGS = [82.41, 110.0, 146.83, 196.0, 246.94, 329.63];            // E A D G B E
    const t0 = performance.now();
    // virtual hardware and wiring (capture -> tuner -> playback) so the Jacks view has jacks and cables without a MOD; a real tuner's metadata wins if it was fetched
    const audio = (symbol, name, index) => ({ valid: true, index, name, symbol, shortName: name });
    const seedPorts = () => {
      if (!st.slots.has(LABEL)) return;
      let changed = false;
      for (const [path, dir] of [["capture_1", 0], ["capture_2", 0], ["playback_1", 1], ["playback_2", 1]] as const) {
        if (!st.hw.has(path)) { st.hw.set(path, { kind: "audio", dir }); changed = true; }
      }
      if (!st.meta.has(URI)) { st.meta.set(URI, { ports: { audio: { input: [audio("in", "In", 0)], output: [audio("out", "Out", 0)] } } }); changed = true; }
      const meta = st.meta.get(URI), ins = meta?.ports?.audio?.input?.[0]?.symbol, outs = meta?.ports?.audio?.output?.[0]?.symbol;
      for (const e of [ins && `capture_1 ${LABEL}/${ins}`, outs && `${LABEL}/${outs} playback_1`]) if (e && !st.edges.has(e)) { st.edges.add(e); changed = true; }
      if (changed) scheduleRender();
    };
    setInterval(() => {
      if (!st.slots.has(LABEL)) {
        applyEvent({ type: "add", label: LABEL, uri: URI, x: 99999, y: 99999, bypassed: false });
        const sl = st.slots.get(LABEL); if (sl) { sl.demo = true; st.open.add(LABEL); scheduleRender(); }
      }
      seedPorts();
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
}
