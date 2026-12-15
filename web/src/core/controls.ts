// Control ports of a plugin: a TypeScript port of src/mod_rack/controls.py (PortControl, parse_control_ports).
// Python is the reference: tests/golden/controls.json is produced by the real class (tests/gen_controls_golden.py) and
// web/tests/port-control.test.js replays it. DOM-free.
//
// Python's `round()` rounds half to even and f"{v:.2f}" rounds the exact binary value half to even; JS differs on both, so
// `pyRound` and `pyFixed2` below reproduce Python.

export interface ScalePoint { valid?: boolean; value: number; label: string }
export interface Units { label?: string; render?: string; symbol?: string }
export interface Ranges { minimum?: number; maximum?: number; default?: number }
/** A port as /effect/get sends it (schema.effect.Port). */
export interface Port {
  valid?: boolean; index: number; name: string; symbol: string; shortName?: string;
  ranges?: Ranges | null; units?: Units | null; comment?: string; designation?: string;
  properties?: string[]; rangeSteps?: number; scalePoints?: ScalePoint[];
}
export type PortDirection = "input" | "output";

/** Python's round(x): to the nearest integer, ties to even. */
export function pyRound(x: number): number {
  const f = Math.floor(x), d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

/** f"{v:.2f}": the exact binary value rounded to 2 decimals, a true tie goes to the even digit (toFixed would go up). */
export function pyFixed2(v: number): string {
  if (!Number.isFinite(v)) return Number.isNaN(v) ? "nan" : v > 0 ? "inf" : "-inf";
  const s = v.toFixed(40), dot = s.indexOf(".");                       // toFixed is exact: the expansion of the double itself
  const third = s[dot + 3], rest = s.slice(dot + 4);
  if (third === "5" && /^0*$/.test(rest)) {                            // a real tie: round half to even on the 2nd decimal
    const kept = s.slice(0, dot + 3), last = Number(kept[kept.length - 1]);
    if (last % 2 === 0) return kept;
  }
  return v.toFixed(2);
}

export interface PortControl {
  readonly port: Port;
  readonly portType: "control";
  readonly direction: PortDirection;
  readonly index: number;
  readonly name: string;
  readonly shortName: string;
  readonly symbol: string;
  readonly properties: string[];
  readonly default: number;
  readonly maximum: number;
  readonly minimum: number;
  readonly units: Units | null;
  readonly rangeSteps: number;
  readonly scalePoints: ScalePoint[];
  value: number;                      // the setter clamps
  readonly isToggled: boolean;
  readonly isInteger: boolean;
  readonly isLogarithmic: boolean;
  readonly isEnumeration: boolean;
  readonly isTrigger: boolean;
  readonly isContinuous: boolean;
  clamp(val: number): number;
  normalize(val?: number | null): number;
  denormalize(normalized: number): number;
  getScalePointLabel(val?: number | null): string | null;
  formatValue(val?: number | null): string;
}

export function createPortControl(port: Port, direction: PortDirection): PortControl {
  let raw: number | null = null;
  const props = port.properties || [];
  const r = port.ranges || null;
  const num = (v: unknown) => (v === undefined || v === null ? 0 : Number(v));
  const c: PortControl = {
    port, portType: "control", direction,
    get index() { return port.index; },
    get name() { return port.name; },
    get shortName() { return port.shortName || ""; },
    get symbol() { return port.symbol; },
    get properties() { return props; },
    get default() { return r ? num(r.default) : 0.0; },
    get maximum() { return r ? num(r.maximum) : 0.0; },
    get minimum() { return r ? num(r.minimum) : 0.0; },
    get units() { return port.units || null; },
    get rangeSteps() { return port.rangeSteps || 0; },
    get scalePoints() { return port.scalePoints || []; },
    get value() { return raw !== null ? raw : c.default; },
    set value(v: number) { raw = c.clamp(v); },
    get isToggled() { return props.includes("toggled"); },
    get isInteger() { return props.includes("integer"); },
    get isLogarithmic() { return props.includes("logarithmic"); },
    get isEnumeration() { return props.includes("enumeration"); },
    get isTrigger() { return props.includes("trigger"); },
    get isContinuous() { return !(c.isToggled || c.isEnumeration || c.isTrigger); },

    /** Clamp to the valid range, respecting rangeSteps and integer. */
    clamp(val) {
      const min = c.minimum, max = c.maximum;
      let clamped = Math.max(min, Math.min(max, val));
      if (c.rangeSteps > 1) {                                            // quantize to discrete steps
        const step = (max - min) / (c.rangeSteps - 1);
        clamped = min + pyRound((clamped - min) / step) * step;
      }
      if (c.isInteger) clamped = pyRound(clamped);
      return clamped;
    },
    /** 0.0 - 1.0; logarithmic controls use log scaling. */
    normalize(val) {
      const v = val !== undefined && val !== null ? val : c.value;
      const min = c.minimum, max = c.maximum;
      if (max === min) return 0.0;
      if (c.isLogarithmic && min > 0) return Math.log(v / min) / Math.log(max / min);
      return (v - min) / (max - min);
    },
    denormalize(normalized) {
      const n = Math.max(0.0, Math.min(1.0, normalized)), min = c.minimum, max = c.maximum;
      const val = c.isLogarithmic && min > 0 ? min * Math.pow(max / min, n) : min + n * (max - min);
      return c.clamp(val);
    },
    getScalePointLabel(val) {
      const sps = c.scalePoints;
      if (!sps.length) return null;
      const v = val !== undefined && val !== null ? val : c.value;
      for (const sp of sps) if (sp.value === v) return sp.label;
      return null;
    },
    /** The value for display, with units. */
    formatValue(val) {
      const v = val !== undefined && val !== null ? val : c.value;
      if (c.isEnumeration) {
        const label = c.getScalePointLabel(v);
        if (label) return label;
      }
      if (c.isToggled) return v >= 0.5 ? "On" : "Off";
      const formatted = c.isInteger ? String(Math.trunc(v)) : pyFixed2(v).replace(/0+$/, "").replace(/\.$/, "");
      const u = c.units;
      return u ? `${formatted} ${u.symbol || ""}` : formatted;
    },
  };
  return c;
}

/** Parse all control ports of an /effect/get answer: the inputs, then the outputs (invalid ports dropped; `notOnGUI` ones too when filtering). */
export function parseControlPorts(effect: { ports?: { control?: { input?: Port[]; output?: Port[] } } }, { filterGuiControls = true } = {}): PortControl[] {
  const cp = (effect.ports && effect.ports.control) || {};
  let inputs = cp.input || [], outputs = cp.output || [];
  if (filterGuiControls) {
    const onGui = (p: Port) => !(p.properties || []).includes("notOnGUI");
    inputs = inputs.filter(onGui);
    outputs = outputs.filter(onGui);
  }
  const valid = (p: Port) => p.valid !== false;
  return [
    ...inputs.filter(valid).map((p) => createPortControl(p, "input")),
    ...outputs.filter(valid).map((p) => createPortControl(p, "output")),
  ];
}
