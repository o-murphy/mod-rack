// The validation of the config models as pydantic does it, with the same ValidationError text (the router shows it to the user): every error, not only the first,
// the error type, the input as Python prints it, its type. Covers what PluginConfig / HardwareConfig / RackConfig use: str, list[str], bool (lax), a StrEnum, a model.
// Reference: tests/gen_pydantic_golden.py (the real pydantic), replayed by tests/pydantic.test.js. pydantic 2.14.
import { PyFloat, pyTypeName, reprForError, toPlain, type PyValue } from "./pyjson.ts";

export const PYDANTIC_DOCS = "https://errors.pydantic.dev/2.14/v/";

export interface ErrorDetail { loc: (string | number)[]; type: string; msg: string; input: PyValue }

export class ValidationError extends Error {
  readonly title: string;
  readonly details: ErrorDetail[];
  constructor(title: string, details: ErrorDetail[]) {
    super(format(title, details));
    this.title = title;
    this.details = details;
  }
}

/** str(ValidationError) */
export function format(title: string, details: ErrorDetail[]): string {
  const n = details.length;
  const lines = [`${n} validation error${n === 1 ? "" : "s"} for ${title}`];
  for (const d of details) {
    if (d.loc.length) lines.push(d.loc.join("."));
    lines.push(`  ${d.msg} [type=${d.type}, input_value=${reprForError(d.input)}, input_type=${pyTypeName(d.input)}]`);
    lines.push(`    For further information visit ${PYDANTIC_DOCS}${d.type}`);
  }
  return lines.join("\n");
}

export type FieldSpec =
  | { name: string; kind: "str"; required: true }
  | { name: string; kind: "strlist" | "bool"; default: unknown }
  | { name: string; kind: "enum"; values: string[]; default: string };

const I64_MIN = -(2n ** 63n), I64_MAX = 2n ** 63n - 1n;
const TRUE = new Set(["1", "on", "t", "true", "y", "yes"]), FALSE = new Set(["0", "off", "f", "false", "n", "no"]);

/** lax bool: [value] or the error type */
function laxBool(v: PyValue): { ok: boolean } | { err: "bool_type" | "bool_parsing" } {
  if (typeof v === "boolean") return { ok: v };
  if (typeof v === "string") {
    const s = v.toLowerCase();
    return TRUE.has(s) ? { ok: true } : FALSE.has(s) ? { ok: false } : { err: "bool_parsing" };
  }
  if (typeof v === "number" || typeof v === "bigint") {
    const b = BigInt(v);
    if (b < I64_MIN || b > I64_MAX) return { err: "bool_type" };                // an integer that does not fit 64 bits is not read as a number at all
    return b === 0n ? { ok: false } : b === 1n ? { ok: true } : { err: "bool_parsing" };
  }
  if (v instanceof PyFloat) {
    const x = v.value;
    if (!Number.isInteger(x) || x < -(2 ** 63) || x >= 2 ** 63) return { err: "bool_type" };   // nan, inf, 0.5, 1e30
    return x === 0 ? { ok: false } : x === 1 ? { ok: true } : { err: "bool_parsing" };
  }
  return { err: "bool_type" };
}

const MESSAGES: Record<string, string> = {
  missing: "Field required",
  string_type: "Input should be a valid string",
  list_type: "Input should be a valid list",
  bool_type: "Input should be a valid boolean",
  bool_parsing: "Input should be a valid boolean, unable to interpret input",
  string_unicode: "Input should be a valid string, unable to parse raw data as a unicode string",
};

/** a string with an unpaired surrogate (Python allows it, UTF-8 does not): a str field keeps it, but a bool / enum parse of it cannot read it as text */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** `Model.model_validate(input)`: the dumped value (what model_dump(mode="json") gives), or a thrown ValidationError */
export function validateModel(title: string, fields: FieldSpec[], input: PyValue): Record<string, unknown> {
  if (!(input instanceof Map)) {
    throw new ValidationError(title, [{ loc: [], type: "model_type", msg: `Input should be a valid dictionary or instance of ${title}`, input }]);
  }
  const errors: ErrorDetail[] = [], out: Record<string, unknown> = {};
  const add = (loc: (string | number)[], type: string, inputValue: PyValue, msg = MESSAGES[type]) => errors.push({ loc, type, msg, input: inputValue });
  for (const f of fields) {
    if (!input.has(f.name)) {
      if ("required" in f) add([f.name], "missing", input);
      else out[f.name] = structuredClone(f.default);
      continue;
    }
    const v = input.get(f.name)!;
    if (f.kind === "str") {
      if (typeof v === "string") out[f.name] = v; else add([f.name], "string_type", v);
    } else if (f.kind === "strlist") {
      if (!Array.isArray(v)) { add([f.name], "list_type", v); continue; }
      const items: string[] = [];
      v.forEach((x, i) => { if (typeof x === "string") items.push(x); else add([f.name, i], "string_type", x); });
      out[f.name] = items;
    } else if (f.kind === "bool") {
      if (typeof v === "string" && LONE_SURROGATE.test(v)) { add([f.name], "string_unicode", v); continue; }
      const r = laxBool(v);
      if ("ok" in r) out[f.name] = r.ok; else add([f.name], r.err, v);
    } else if (f.kind === "enum") {
      if (typeof v === "string" && LONE_SURROGATE.test(v)) add([f.name], "string_unicode", v);
      else if (typeof v === "string" && f.values.includes(v)) out[f.name] = v;
      else add([f.name], "enum", v, `Input should be ${f.values.slice(0, -1).map((x) => `'${x}'`).join(", ")} or '${f.values[f.values.length - 1]}'`);
    }
  }
  if (errors.length) throw new ValidationError(title, errors);
  return out;
}

// ---------- the models of schema/config.py ----------
export const ROUTING_MODE_VALUES = ["linear", "hard_bypass", "tripple_track", "patchbay"];

export const PLUGIN_CONFIG: FieldSpec[] = [
  { name: "name", kind: "str", required: true }, { name: "uri", kind: "str", required: true },
  { name: "category", kind: "strlist", default: [] }, { name: "disable_ports", kind: "strlist", default: [] },
  { name: "join_inputs", kind: "bool", default: false }, { name: "join_outputs", kind: "bool", default: false },
];
export const HARDWARE_CONFIG: FieldSpec[] = [
  { name: "disable_ports", kind: "strlist", default: [] }, { name: "join_inputs", kind: "bool", default: false }, { name: "join_outputs", kind: "bool", default: false },
];
export const RACK_CONFIG: FieldSpec[] = [
  { name: "routing_mode", kind: "enum", values: ROUTING_MODE_VALUES, default: "hard_bypass" }, { name: "filter_gui_controls", kind: "bool", default: true },
];
export const MODELS: Record<string, FieldSpec[]> = { PluginConfig: PLUGIN_CONFIG, HardwareConfig: HARDWARE_CONFIG, RackConfig: RACK_CONFIG };

export { toPlain };
