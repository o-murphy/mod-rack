// Python's view of the JSON a client sends: `json.loads` (ints and floats are different things, big integers stay exact, NaN / Infinity are accepted, a lone
// surrogate escape stays) and `repr()` of the result. The error text of a pydantic ValidationError prints the offending input with repr (core/pydantic.ts).
// Values: null = None, boolean, number = int (safe range) / bigint = int (bigger), PyFloat = float, string, PyValue[] = list, Map = dict.

export class PyFloat { readonly value: number; constructor(value: number) { this.value = value; } }
export type PyValue = null | boolean | number | bigint | PyFloat | string | PyValue[] | Map<string, PyValue>;

export class PyJsonError extends Error {}

/** json.loads(text); throws PyJsonError where Python raises JSONDecodeError */
export function parsePyJson(text: string): PyValue {
  let i = 0;
  const fail = (msg: string): never => { throw new PyJsonError(`${msg}: char ${i}`); };
  const ws = () => { while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++; };
  const NUM = /-?(?:0|[1-9][0-9]*)(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;

  function string(): string {
    i++;                                                                        // opening quote
    let out = "";
    for (;;) {
      if (i >= text.length) fail("Unterminated string");
      const c = text[i];
      if (c === '"') { i++; return out; }
      if (c === "\\") {
        const e = text[i + 1];
        const simple: Record<string, string> = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (e === "u") {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("Invalid \\uXXXX escape");
          out += String.fromCharCode(parseInt(hex, 16));                        // a surrogate pair is two escapes: UTF-16 puts them together by itself
          i += 6;
        } else if (e !== undefined && e in simple) { out += simple[e]; i += 2; } else fail("Invalid \\escape");
      } else if (c < " ") fail("Invalid control character");
      else { out += c; i++; }
    }
  }

  function value(): PyValue {
    ws();
    const c = text[i];
    if (c === '"') return string();
    if (c === "{") {
      i++;
      const m = new Map<string, PyValue>();
      ws();
      if (text[i] === "}") { i++; return m; }
      for (;;) {
        ws();
        if (text[i] !== '"') fail("Expecting property name enclosed in double quotes");
        const k = string();
        ws();
        if (text[i] !== ":") fail("Expecting ':' delimiter");
        i++;
        m.set(k, value());                                                      // a repeated key: the last value wins, the key keeps its first place (a dict)
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return m; }
        fail("Expecting ',' delimiter");
      }
    }
    if (c === "[") {
      i++;
      const a: PyValue[] = [];
      ws();
      if (text[i] === "]") { i++; return a; }
      for (;;) {
        a.push(value());
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return a; }
        fail("Expecting ',' delimiter");
      }
    }
    if (text.startsWith("null", i)) { i += 4; return null; }
    if (text.startsWith("true", i)) { i += 4; return true; }
    if (text.startsWith("false", i)) { i += 5; return false; }
    if (text.startsWith("NaN", i)) { i += 3; return new PyFloat(NaN); }
    if (text.startsWith("Infinity", i)) { i += 8; return new PyFloat(Infinity); }
    if (text.startsWith("-Infinity", i)) { i += 9; return new PyFloat(-Infinity); }
    NUM.lastIndex = i;
    const m = NUM.exec(text);
    if (!m) return fail("Expecting value");
    i += m[0].length;
    if (m[1] !== undefined || m[2] !== undefined) return new PyFloat(Number(m[0]));
    const big = BigInt(m[0]);
    return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big;
  }

  const v = value();
  ws();
  if (i !== text.length) fail("Extra data");
  return v;
}

/** `type(x).__name__` */
export function pyTypeName(v: PyValue): string {
  if (v === null) return "NoneType";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number" || typeof v === "bigint") return "int";
  if (v instanceof PyFloat) return "float";
  if (typeof v === "string") return "str";
  return Array.isArray(v) ? "list" : "dict";
}

/** repr(float): shortest digits, fixed notation for exponents -4 .. 15, otherwise d.ddde+XX */
export function floatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mant, exp] = Math.abs(x).toExponential().split("e");                   // shortest digits that round-trip, like repr
  const e = Number(exp), digits = mant.replace(".", ""), sign = x < 0 ? "-" : "";
  if (e >= -4 && e < 16) {
    if (e >= 0) {
      const int = digits.padEnd(e + 1, "0").slice(0, e + 1), frac = digits.slice(e + 1);
      return sign + int + "." + (frac || "0");
    }
    return sign + "0." + "0".repeat(-e - 1) + digits;
  }
  const d = digits.length > 1 ? digits[0] + "." + digits.slice(1) : digits;
  return `${sign}${d}e${e < 0 ? "-" : "+"}${String(Math.abs(e)).padStart(2, "0")}`;
}

// str.isprintable() is false for these categories (except the ASCII space)
const NONPRINTABLE = /^[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]$/u;

/** repr(str) */
export function strRepr(s: string): string {
  const quote = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of s) {                                                         // by code point (a lone surrogate comes as itself)
    const cp = ch.codePointAt(0)!;
    if (ch === quote || ch === "\\") out += "\\" + ch;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch !== " " && NONPRINTABLE.test(ch)) out += cp < 0x100 ? "\\x" + cp.toString(16).padStart(2, "0") : cp < 0x10000 ? "\\u" + cp.toString(16).padStart(4, "0") : "\\U" + cp.toString(16).padStart(8, "0");
    else out += ch;
  }
  return out + quote;
}

/** repr(x) */
export function pyRepr(v: PyValue): string {
  if (v === null) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (v instanceof PyFloat) return floatRepr(v.value);
  if (typeof v === "string") return strRepr(v);
  if (Array.isArray(v)) return "[" + v.map(pyRepr).join(", ") + "]";
  return "{" + [...v].map(([k, x]) => `${strRepr(k)}: ${pyRepr(x)}`).join(", ") + "}";
}

const enc = new TextEncoder();
/** the longest prefix of `chars` that is at most `max` UTF-8 bytes */
function prefixBytes(chars: string[], max: number): string {
  let n = 0, out = "";
  for (const c of chars) { const b = enc.encode(c).length; if (n + b > max) break; n += b; out += c; }
  return out;
}
function suffixBytes(chars: string[], max: number): string {
  let n = 0, out = "";
  for (let i = chars.length - 1; i >= 0; i--) { const b = enc.encode(chars[i]).length; if (n + b > max) break; n += b; out = chars[i] + out; }
  return out;
}

/** how pydantic-core prints an input: repr, and when it is longer than 50 bytes the first 25 bytes + "..." + the last 24 (cut at a character boundary) */
export function reprForError(v: PyValue): string {
  const r = pyRepr(v), chars = [...r];
  return enc.encode(r).length > 50 ? prefixBytes(chars, 25) + "..." + suffixBytes(chars, 24) : r;
}

/** the plain JS value (floats as numbers, dicts as objects): what the rest of the code works with */
export function toPlain(v: PyValue): unknown {
  if (v instanceof PyFloat) return v.value;
  if (typeof v === "bigint") return Number(v);
  if (Array.isArray(v)) return v.map(toPlain);
  if (v instanceof Map) { const o: Record<string, unknown> = {}; for (const [k, x] of v) Object.defineProperty(o, k, { value: toPlain(x), enumerable: true, writable: true, configurable: true }); return o; }
  return v;
}
