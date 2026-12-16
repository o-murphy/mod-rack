// The config models' validation and their ValidationError text against the real pydantic (tests/golden/pydantic.json, tests/gen_pydantic_golden.py)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parsePyJson } from "../src/core/pyjson.ts";
import { MODELS, validateModel, ValidationError } from "../src/core/pydantic.ts";

const golden = JSON.parse(readFileSync(new URL("../../tests/golden/pydantic.json", import.meta.url), "utf8"));

test("every model / input: the same result or the same error text as pydantic", () => {
  let bad = 0;
  for (const c of golden.cases) {
    let got;
    try { got = { ok: true, value: validateModel(c.model, MODELS[c.model], parsePyJson(c.json)) }; }
    catch (e) {
      if (!(e instanceof ValidationError)) throw e;
      got = { ok: false, message: e.message, errors: e.details.map((d) => ({ loc: d.loc.join("."), type: d.type, msg: d.msg })) };
    }
    const want = c.ok ? { ok: true, value: c.value } : { ok: false, message: c.message, errors: c.errors };
    try { assert.deepEqual(got, want); } catch (e) { if (bad++ < 5) console.log(c.model, c.json.slice(0, 120), "\n got:", JSON.stringify(got).slice(0, 400), "\n want:", JSON.stringify(want).slice(0, 400)); }
  }
  assert.equal(bad, 0, `${bad} of ${golden.cases.length} differ`);
});
