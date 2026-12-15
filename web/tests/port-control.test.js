// Replays tests/golden/controls.json (written by the real Python PortControl: tests/gen_controls_golden.py).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseControlPorts, createPortControl, pyRound, pyFixed2 } from "../src/core/controls.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const golden = JSON.parse(readFileSync(process.env.CONTROLS_GOLDEN || root + "tests/golden/controls.json", "utf8"));

// math.log can differ from Math.log in the last bit; everything else must be identical
const same = (got, exp, what) => {
  if (exp && typeof exp === "object") return assert.ok(!Number.isFinite(got), `${what}: Python raised ${exp.error}, got ${got}`);   // log of <= 0: ValueError there, NaN / -Infinity here
  if (typeof exp === "string" && typeof got === "number") return assert.equal(String(got), exp === "nan" ? "NaN" : exp === "inf" ? "Infinity" : "-Infinity", what);
  if (typeof exp === "number" && typeof got === "number" && !Number.isInteger(exp)) return assert.ok(Math.abs(got - exp) <= 1e-12 * Math.max(1, Math.abs(exp)), `${what}: ${got} vs ${exp}`);
  assert.equal(got, exp, what);
};

for (const c of golden.cases) {
  test(`controls: ${c.name}`, () => {
    const controls = parseControlPorts(c.effect, { filterGuiControls: c.filter });
    assert.deepEqual(controls.map((x) => x.symbol), c.controls.map((x) => x.symbol));
    controls.forEach((ctl, i) => {
      const e = c.controls[i], at = `${ctl.symbol}`;
      assert.equal(ctl.index, e.index, at); assert.equal(ctl.name, e.name, at); assert.equal(ctl.shortName, e.short_name, at);
      assert.equal(ctl.direction, e.direction, at);
      assert.equal(ctl.default, e.default, at); assert.equal(ctl.minimum, e.minimum, at); assert.equal(ctl.maximum, e.maximum, at);
      assert.equal(ctl.rangeSteps, e.range_steps, at); assert.deepEqual(ctl.properties, e.properties, at);
      assert.deepEqual([ctl.isToggled, ctl.isInteger, ctl.isLogarithmic, ctl.isEnumeration, ctl.isTrigger, ctl.isContinuous], e.flags, at);
      assert.equal(ctl.value, e.initial_value, at); assert.equal(ctl.formatValue(), e.initial_format, at);
      for (const p of e.probes) {
        const w = `${at} @ ${p.v}`;
        same(ctl.clamp(p.v), p.clamp, w + " clamp");
        same(ctl.normalize(p.v), p.normalize, w + " normalize");
        same(ctl.denormalize(p.v), p.denormalize, w + " denormalize");
        assert.equal(ctl.getScalePointLabel(p.v), p.label, w + " label");
        assert.equal(ctl.formatValue(p.v), p.format, w + " format");
        const c2 = createPortControl(ctl.port, ctl.direction);
        c2.value = p.v;
        assert.equal(c2.value, p.stored, w + " stored"); assert.equal(c2.formatValue(), p.stored_format, w + " stored format");
      }
    });
  });
}

test("pyRound / pyFixed2 follow Python (ties to even)", () => {
  assert.deepEqual([0.5, 1.5, 2.5, -0.5, -1.5, -2.5, 2.4, 2.6].map(pyRound), [0, 2, 2, 0, -2, -2, 2, 3]);
  assert.deepEqual([0.125, 0.375, 2.675, 1.005, 0.5, -0.125, -0.375, 100].map(pyFixed2), ["0.12", "0.38", "2.67", "1.00", "0.50", "-0.12", "-0.38", "100.00"]);
});
