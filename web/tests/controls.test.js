import test from "node:test";
import assert from "node:assert/strict";
import { valueMap, hasDef, polar, arcPath, ARC_START, ARC_END } from "../src/js/controls.js";

test("valueMap: linear", () => {
  const { toT, fromT } = valueMap({ min: 0, max: 10, log: false, integer: false });
  assert.equal(toT(5), 0.5);
  assert.equal(fromT(0.25), 2.5);
  assert.equal(fromT(-1), 0);          // clamped
  assert.equal(fromT(2), 10);
});

test("valueMap: logarithmic and integer", () => {
  const lg = valueMap({ min: 20, max: 20000, log: true, integer: false });
  assert.ok(Math.abs(lg.toT(632.4555) - 0.5) < 1e-4);              // geometric mean sits in the middle
  assert.ok(Math.abs(lg.fromT(0.5) - 632.4555) < 0.01);
  const it = valueMap({ min: 0, max: 28, log: false, integer: true });
  assert.equal(it.fromT(0.5), 14);
  assert.equal(Number.isInteger(it.fromT(0.333)), true);
  assert.equal(valueMap({ min: 1, max: 1 }).toT(1), 0);            // no range: no division by zero
});

test("hasDef: only a finite default inside the range", () => {
  assert.equal(hasDef({ def: 0.5, min: 0, max: 1 }), true);
  assert.equal(hasDef({ def: NaN, min: 0, max: 1 }), false);
  assert.equal(hasDef({ def: 2, min: 0, max: 1 }), false);
  assert.equal(hasDef({ min: 0, max: 1 }), false);
});

test("arc geometry", () => {
  const [x, y] = polar(42, 42, 10, 0);                              // 0 deg = straight up
  assert.ok(Math.abs(x - 42) < 1e-9 && Math.abs(y - 32) < 1e-9);
  assert.match(arcPath(42, 42, 34, ARC_START, ARC_END), /^M [\d.\-e ]+ A 34 34 0 1 1 /);   // 270 deg sweep = large arc
  assert.match(arcPath(42, 42, 34, ARC_START, -90), / 0 0 1 /);
});
