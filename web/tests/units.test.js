import test from "node:test";
import assert from "node:assert/strict";
import { fmtUnit, parseTyped } from "../src/js/units.js";

const f = (unit, value, integer = false) => fmtUnit({ unit, value, integer });
const p = (text, unit) => parseTyped(text, { unit });

test("fmtUnit: MOD-style units", () => {
  assert.equal(f("Hz", 1200), "1.20 kHz");
  assert.equal(f("Hz", 440), "440 Hz");
  assert.equal(f("Hz", 15000), "15.0 kHz");
  assert.equal(f("ms", 1500), "1.50 s");
  assert.equal(f("s", 0.25), "250 ms");
  assert.equal(f("dB", -3.456), "-3.5 dB");
  assert.equal(f("%", 42.37), "42.4 %");
  assert.equal(f("note", 61, true), "C#4 (61)");
  assert.equal(f("", 0.5), "0.50");
});

test("parseTyped: suffixes are converted to the port's unit", () => {
  assert.equal(p("1.2k", "Hz"), 1200);
  assert.equal(p("1,2 kHz", "Hz"), 1200);
  assert.equal(p("500", "Hz"), 500);
  assert.equal(p("1.5 s", "ms"), 1500);
  assert.equal(p("250ms", "s"), 0.25);
  assert.equal(p("C#4", "note"), 61);
  assert.equal(p("-6 dB", "dB"), -6);
  assert.ok(Number.isNaN(p("abc", "Hz")));
});
