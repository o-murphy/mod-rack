// Value formatting and typed-value parsing for controls (pure functions: no DOM, no state).
// A control `c` is { value, unit, integer, ... } as built from /effect/get (see main.js).

export function fmtValue(c) {
  if (c.integer) return String(Math.round(c.value));
  const a = Math.abs(c.value);
  return c.value.toFixed(a >= 100 ? 0 : a >= 10 ? 1 : 2);
}
// value with its unit the way MOD shows it: 1200 Hz -> 1.20 kHz, 1500 ms -> 1.50 s, MIDI notes by name, dB / % with one decimal
const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
export function fmtUnit(c) {
  const v = c.value, u = c.unit || "", a = Math.abs(v);
  if (u === "note" && Number.isFinite(v)) { const n = Math.round(v); return `${NOTE_NAMES[((n % 12) + 12) % 12]}${Math.floor(n / 12) - 1} (${n})`; }
  if (u === "Hz" && a >= 1000) return (v / 1000).toFixed(a >= 10000 ? 1 : 2) + " kHz";
  if (u === "ms" && a >= 1000) return (v / 1000).toFixed(2) + " s";
  if (u === "s" && a > 0 && a < 1) return Math.round(v * 1000) + " ms";
  if (u === "%" || u === "dB") return (c.integer ? String(Math.round(v)) : v.toFixed(a >= 100 ? 0 : 1)) + " " + u;
  return fmtValue(c) + (u && u.trim() ? " " + u : "");
}
// typed text -> value in the port's own unit: "1.2k" / "1.2 kHz" (Hz), "1.5 s" / "250ms" (ms, s), note names "C#4" (MIDI note), plain numbers
export function parseTyped(text, c) {
  const t = String(text).trim();
  if (c.unit === "note") {
    const m = /^([A-Ga-g])([#b]?)(-?\d+)$/.exec(t);
    if (m) { const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1].toUpperCase()] + (m[2] === "#" ? 1 : m[2] === "b" ? -1 : 0); return base + (Number(m[3]) + 1) * 12; }
  }
  const m = /^(-?\d*[.,]?\d+)\s*([a-zA-Z%]*)$/.exec(t);
  if (!m) return NaN;
  let v = parseFloat(m[1].replace(",", ".")); const suf = m[2].toLowerCase();
  if (!suf || suf === "%" || suf === "db") return v;
  if (c.unit === "Hz") return suf === "k" || suf === "khz" ? v * 1000 : v;
  if (c.unit === "ms") return suf === "s" ? v * 1000 : v;
  if (c.unit === "s") return suf === "ms" ? v / 1000 : v;
  return suf === "k" ? v * 1000 : v;
}
