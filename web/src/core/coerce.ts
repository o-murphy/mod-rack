// pydantic v2 "lax mode" for the few types the schemas use (bool, int, float, str, list, optional, nested model), as the installed pydantic
// (2.14) behaves. Python is the reference: tests/gen_schema_golden.py records the answers of the real models; web/tests/schema.test.js replays them.
// DOM-free.

/** `undefined` = the value is not valid for the type. */
export type Coerced<T> = T | undefined;

const PY_SPACE = /^[\s\u001c-\u001f\u0085]+|[\s\u001c-\u001f\u0085]+$/g;     // str.strip(): the whitespace Python knows
const strip = (s: string) => s.replace(PY_SPACE, "");

const TRUE = new Set(["1", "on", "t", "true", "y", "yes"]), FALSE = new Set(["0", "off", "f", "false", "n", "no"]);

/** bool: a bool, the numbers 0 and 1, or one of the words (any case, no spaces around). */
export function coerceBool(v: unknown): Coerced<boolean> {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v === 1 ? true : v === 0 ? false : undefined;
  if (typeof v === "string") { const l = v.toLowerCase(); return TRUE.has(l) ? true : FALSE.has(l) ? false : undefined; }
  return undefined;
}

const FLOAT_RE = /^[+-]?(\d+(_\d+)*(\.(\d+(_\d+)*)?)?|\.\d+(_\d+)*)([eE][+-]?\d+(_\d+)*)?$/;
const SPECIAL_RE = /^([+-]?)(nan|inf|infinity)$/i;
/** float: a number, a bool (1.0 / 0.0), or a numeric string (spaces around are fine, `1_0`, `.5`, `5.`, `1e3`, `inf`, `nan`). */
export function coerceFloat(v: unknown): Coerced<number> {
  if (typeof v === "number") return v;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v !== "string") return undefined;
  const s = strip(v);
  const sp = SPECIAL_RE.exec(s);
  if (sp) return /^nan$/i.test(sp[2]) ? NaN : sp[1] === "-" ? -Infinity : Infinity;
  return FLOAT_RE.test(s) ? Number(s.replaceAll("_", "")) : undefined;
}

const INT_RE = /^[+-]?\d+(_\d+)*$/, INT_FRAC_RE = /^([+-]?\d+(_\d+)*)\.0+$/;
const I64 = 2 ** 63;
/** int: an integral number below 2^63, a bool, or a string of digits (`+1`, `1_0`, `1.0`; not `1.5`, `1e3`). */
export function coerceInt(v: unknown): Coerced<number> {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return Number.isInteger(v) && Math.abs(v) < I64 ? (v === 0 ? 0 : v) : undefined;
  if (typeof v !== "string") return undefined;
  const s = strip(v);
  if (INT_RE.test(s)) return Number(s.replaceAll("_", "")) || 0;
  const m = INT_FRAC_RE.exec(s);
  return m ? Number(m[1].replaceAll("_", "")) || 0 : undefined;
}

/** str: only a string (numbers and bools are rejected). */
export const coerceStr = (v: unknown): Coerced<string> => (typeof v === "string" ? v : undefined);

// ---------- models ----------

/** `{ strTagged }`: a str that is the last branch of a union (`Literal[...] | str`): pydantic names the first branch in the error location. */
export type Type = "str" | "int" | "float" | "bool" | { list: Type } | { opt: Type } | { model: Model } | { strTagged: string };
export interface Field { type: Type; required?: boolean; def?: () => unknown; alias?: string }
export type Model = Record<string, Field>;

/** `loc` is dotted, like the first error of pydantic: "ports.audio.input.0.index". */
export class SchemaError extends Error {
  loc: string;
  constructor(loc: string, message = "invalid") { super(`${loc}: ${message}`); this.loc = loc; }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function coerce(t: Type, v: unknown, path: (string | number)[]): unknown {
  const fail = (): never => { throw new SchemaError(path.join(".")); };
  if (t === "str") { const r = coerceStr(v); return r === undefined ? fail() : r; }
  if (t === "int") { const r = coerceInt(v); return r === undefined ? fail() : r; }
  if (t === "float") { const r = coerceFloat(v); return r === undefined ? fail() : r; }
  if (t === "bool") { const r = coerceBool(v); return r === undefined ? fail() : r; }
  if ("strTagged" in t) { if (typeof v !== "string") path = [...path, t.strTagged]; const r = coerceStr(v); return r === undefined ? fail() : r; }
  if ("list" in t) {
    if (!Array.isArray(v)) return fail();
    return v.map((x, i) => coerce(t.list, x, [...path, i]));
  }
  if ("opt" in t) return v === null || v === undefined ? null : coerce(t.opt, v, path);
  return validateModel(t.model, v, path);
}

/** The model's fields in order; the first problem throws SchemaError. Unknown keys are ignored; defaults are filled in. */
export function validateModel(model: Model, data: unknown, path: (string | number)[] = []): Record<string, unknown> {
  if (!isObj(data)) throw new SchemaError(path.join("."));
  const out: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(model)) {
    const key = f.alias ?? name, v = data[key];
    if (v === undefined) {
      if (f.required) throw new SchemaError([...path, key].join("."), "required");
      out[name] = f.def ? f.def() : null;
    } else out[name] = coerce(f.type, v, [...path, key]);
  }
  return out;
}
