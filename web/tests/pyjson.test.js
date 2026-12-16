// parsePyJson / pyRepr against Python's json.loads / repr (tests/golden/pydantic.json "reads", tests/gen_pydantic_golden.py)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parsePyJson, pyRepr, pyTypeName, PyJsonError } from "../src/core/pyjson.ts";

const golden = JSON.parse(readFileSync(new URL("../../tests/golden/pydantic.json", import.meta.url), "utf8"));

test("json.loads + repr match Python", () => {
  for (const r of golden.reads) {
    if (r.error) { assert.throws(() => parsePyJson(r.text), PyJsonError, JSON.stringify(r.text)); continue; }
    const v = parsePyJson(r.text);
    assert.equal(pyRepr(v), r.repr, JSON.stringify(r.text));
    assert.equal(pyTypeName(v), r.type, JSON.stringify(r.text));
  }
});
