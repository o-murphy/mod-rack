// Replays tests/golden/schema.json (written by the real pydantic models: tests/gen_schema_golden.py).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { coerceBool, coerceInt, coerceFloat, coerceStr, SchemaError } from "../src/core/coerce.ts";
import { validateEffect } from "../src/core/effect.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const golden = JSON.parse(readFileSync(process.env.SCHEMA_GOLDEN || root + "tests/golden/schema.json", "utf8"));
const fns = { bool: coerceBool, int: coerceInt, float: coerceFloat, str: coerceStr };

for (const [type, rows] of Object.entries(golden.primitives)) {
  test(`coerce ${type}: every probe answers like pydantic`, () => {
    const bad = [];
    for (const r of rows) {
      const got = fns[type](r.in);
      const exp = r.error ? undefined : r.out && typeof r.out === "object" && "float" in r.out ? { nan: NaN, inf: Infinity, "-inf": -Infinity }[r.out.float] : r.out;
      const same = Number.isNaN(exp) ? Number.isNaN(got) : Object.is(got, exp) || (got === exp);
      if (!same) bad.push(`${JSON.stringify(r.in)}: got ${got}, pydantic ${r.error ? "rejects" : exp}`);
    }
    assert.deepEqual(bad, []);
  });
}

for (const c of golden.effects) {
  test(`effect: ${c.name}`, () => {
    if (c.expected.error !== undefined) return assert.throws(() => validateEffect(c.raw), (e) => e instanceof SchemaError && e.loc === c.expected.error, "loc " + c.expected.error);
    assert.deepEqual(validateEffect(c.raw), c.expected.value);
  });
}
