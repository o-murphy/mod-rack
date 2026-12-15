import test from "node:test";
import assert from "node:assert/strict";
import { createState, newSlot, applyMeta } from "../src/core/model.ts";

const port = (symbol, extra = {}) => ({ symbol, name: symbol, ranges: { minimum: 0, maximum: 1, default: 0.5 }, properties: [], scalePoints: [], units: { symbol: "" }, ...extra });

test("createState: defaults without localStorage", () => {
  const st = createState();
  assert.equal(st.mode, "accordion");
  assert.equal(st.accordion, true);
  assert.equal(st.popups, false);
  st.mode = "popup";
  assert.equal(st.popups, true);
  assert.ok(st.slots instanceof Map && st.edges instanceof Set);
});

test("applyMeta: control kinds, flags, hidden ports", () => {
  const data = {
    name: "Test", brand: "ACME",
    ports: { control: {
      input: [
        port("gain", { properties: ["logarithmic"], ranges: { minimum: 0.1, maximum: 10, default: 1 }, units: { symbol: "dB" } }),
        port("on", { properties: ["toggled"] }),
        port("tap", { properties: ["trigger"] }),
        port("mode", { properties: ["enumeration"], scalePoints: [{ value: 0, label: "A" }, { value: 1, label: "B" }] }),
        port("hidden", { properties: ["notOnGUI"] }),
        port(":bypass"),
        port("zero", { properties: ["logarithmic"], ranges: { minimum: 0, maximum: 10, default: 1 } }),
      ],
      output: [port("meter"), port("lat", { properties: ["reportsLatency"] })],
    } },
    parameters: [
      { uri: "urn:t", writable: true, type: "http://lv2plug.in/ns/ext/atom#String", label: "Text" },
      { uri: "urn:n", writable: true, type: "http://lv2plug.in/ns/ext/atom#Int", label: "N", ranges: { minimum: 0, maximum: 5 } },
      { uri: "urn:f", writable: true, type: "http://lv2plug.in/ns/ext/atom#Path", label: "File", fileTypes: ["nammodel"] },
      { uri: "urn:ro", writable: false, type: "http://lv2plug.in/ns/ext/atom#String" },
    ],
  };
  const slot = newSlot("T", "urn:plug", 0, 0);
  const asked = [];
  applyMeta(slot, data, (u) => asked.push(u));
  assert.equal(slot.name, "Test");
  assert.equal(slot.brand, "ACME");
  assert.deepEqual([...slot.controls.keys()], ["gain", "on", "tap", "mode", "zero"]);
  assert.equal(slot.controls.get("gain").log, true);
  assert.equal(slot.controls.get("gain").unit, "dB");
  assert.equal(slot.controls.get("gain").def, 1);
  assert.equal(slot.controls.get("zero").log, false);          // log scale needs min > 0
  assert.equal(slot.controls.get("on").kind, "toggle");
  assert.equal(slot.controls.get("tap").kind, "trigger");
  assert.equal(slot.controls.get("mode").kind, "enum");
  assert.equal(slot.controls.get("mode").integer, true);
  assert.deepEqual([...slot.outputs.keys()], ["meter"]);
  assert.deepEqual([...slot.props.keys()], ["urn:t", "urn:n"]);
  assert.equal(slot.props.get("urn:n").kind, "int");
  assert.deepEqual(asked, ["urn:t", "urn:n"]);                 // unknown patch values are requested
  assert.deepEqual([...slot.files.keys()], ["urn:f"]);
});

test("applyMeta keeps known values", () => {
  const slot = newSlot("T", "u", 0, 0);
  slot.values.set("gain", 0.9);
  slot.patchValues = new Map([["urn:t", ["s", "hello"]]]);
  const asked = [];
  applyMeta(slot, { ports: { control: { input: [port("gain")] } }, parameters: [{ uri: "urn:t", writable: true, type: "http://lv2plug.in/ns/ext/atom#String" }] }, (u) => asked.push(u));
  assert.equal(slot.controls.get("gain").value, 0.9);
  assert.equal(slot.props.get("urn:t").value, "hello");
  assert.deepEqual(asked, []);
});
