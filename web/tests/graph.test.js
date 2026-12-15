import test from "node:test";
import assert from "node:assert/strict";
import { createState } from "../src/core/model.ts";
import { reduceEvent, ensureSlot, applyMetaToSlots } from "../src/core/graph.ts";

const asked = [];
const io = { askPatch: (slot, uri) => asked.push([slot.label, uri]) };
const add = (st, label, x = 0, y = 0) => reduceEvent(st, io, { type: "add", label, uri: "urn:" + label, x, y, bypassed: false });

test("add / remove / removeAll: slots, open set and the links of a removed slot", () => {
  const st = createState();
  assert.deepEqual(add(st, "a"), { loadMeta: "urn:a", render: true });
  add(st, "b");
  reduceEvent(st, io, { type: "connect", src: "a/out", dst: "b/in" });
  reduceEvent(st, io, { type: "connect", src: "capture_1", dst: "a/in" });
  st.open.add("a");
  assert.deepEqual(reduceEvent(st, io, { type: "remove", label: "a" }), { render: true });
  assert.deepEqual([...st.slots.keys()], ["b"]);
  assert.equal(st.open.has("a"), false);
  assert.deepEqual([...st.edges], []);                    // both links of "a" are gone
  reduceEvent(st, io, { type: "removeAll" });
  assert.equal(st.slots.size, 0);
});

test("links and hardware ports ask for a graph refresh", () => {
  const st = createState();
  assert.deepEqual(reduceEvent(st, io, { type: "hwPort", path: "capture_1", kind: "audio", dir: 0 }), { graph: true });
  assert.deepEqual(st.hw.get("capture_1"), { kind: "audio", dir: 0 });
  assert.deepEqual(reduceEvent(st, io, { type: "connect", src: "x", dst: "y" }), { graph: true });
  assert.ok(st.edges.has("x y"));
  reduceEvent(st, io, { type: "disconnect", src: "x", dst: "y" });
  assert.equal(st.edges.size, 0);
  reduceEvent(st, io, { type: "hwPortRemove", path: "capture_1" });
  assert.equal(st.hw.size, 0);
});

test("loadingStart clears slots and links but keeps the hardware", () => {
  const st = createState();
  add(st, "a"); st.edges.add("p q"); st.hw.set("capture_1", { kind: "audio", dir: 0 });
  assert.deepEqual(reduceEvent(st, io, { type: "loadingStart" }), { render: true });
  assert.equal(st.slots.size, 0); assert.equal(st.edges.size, 0); assert.equal(st.hw.size, 1);
});

test("pos: only an order check; an unknown slot renders", () => {
  const st = createState();
  add(st, "a");
  assert.deepEqual(reduceEvent(st, io, { type: "pos", label: "a", x: 5, y: 6 }), { orderCheck: true });
  assert.deepEqual([st.slots.get("a").x, st.slots.get("a").y], [5, 6]);
  assert.deepEqual(reduceEvent(st, io, { type: "pos", label: "zz", x: 1, y: 1 }), { render: true });
});

test("param: value, bypass, redraw callback, no overwrite while dragging", () => {
  const st = createState();
  add(st, "a");
  const s = st.slots.get("a");
  let redraws = 0;
  s.controls.set("gain", { value: 0, redraw: () => redraws++ });
  const fx = reduceEvent(st, io, { type: "param", label: "a", symbol: "gain", value: 0.7 });
  assert.equal(s.values.get("gain"), 0.7); assert.equal(s.controls.get("gain").value, 0.7); assert.equal(redraws, 1);
  assert.deepEqual(fx.skin, [s, { type: "param", symbol: "gain", value: 0.7 }]);
  st.dragging = "a/gain";
  reduceEvent(st, io, { type: "param", label: "a", symbol: "gain", value: 0.9 });
  assert.equal(s.controls.get("gain").value, 0.7); assert.equal(s.values.get("gain"), 0.9);
  const by = reduceEvent(st, io, { type: "param", label: "a", symbol: ":bypass", value: 1 });
  assert.equal(s.bypassed, true); assert.equal(by.touch, s);
  assert.deepEqual(reduceEvent(st, io, { type: "param", label: "none", symbol: "x", value: 1 }), { render: true });
});

test("output: stored and redrawn in place, unknown slot ignored", () => {
  const st = createState();
  add(st, "a");
  const s = st.slots.get("a");
  let n = 0; s.outputs.set("lvl", { value: 0, redraw: () => n++ });
  const fx = reduceEvent(st, io, { type: "output", label: "a", symbol: "lvl", value: 3 });
  assert.equal(s.outputValues.get("lvl"), 3); assert.equal(s.outputs.get("lvl").value, 3); assert.equal(n, 1);
  assert.deepEqual(fx.skin, [s, { type: "output", symbol: "lvl", value: 3 }]);
  assert.deepEqual(reduceEvent(st, io, { type: "output", label: "none", symbol: "lvl", value: 3 }), {});
});

test("patch: remembered; plain props sync, file params touch the card, others render", () => {
  const st = createState();
  add(st, "a");
  const s = st.slots.get("a");
  let synced = 0; s.props = new Map([["urn:text", { value: "", sync: () => synced++ }]]);
  let fx = reduceEvent(st, io, { type: "patch", label: "a", uri: "urn:text", vtype: "s", value: "hi" });
  assert.equal(s.props.get("urn:text").value, "hi"); assert.equal(synced, 1); assert.equal(fx.render, undefined);
  assert.deepEqual(s.patchValues.get("urn:text"), ["s", "hi"]);
  s.files.set("urn:f", { value: "" });
  fx = reduceEvent(st, io, { type: "patch", label: "a", uri: "urn:f", vtype: "p", value: "/x.wav" });
  assert.equal(s.fileValues.get("urn:f"), "/x.wav"); assert.equal(s.files.get("urn:f").value, "/x.wav"); assert.equal(fx.touch, s);
  assert.equal(reduceEvent(st, io, { type: "patch", label: "a", uri: "urn:o", vtype: "s", value: "?" }).render, true);
  assert.deepEqual(reduceEvent(st, io, { type: "patch", label: "zz", uri: "u", vtype: "s", value: "?" }), { skin: undefined, render: true });
});

test("add restores the remembered open state only in 'multi' mode", () => {
  const st = createState();
  st.saved = ["a", "b"];
  add(st, "a");
  assert.equal(st.open.has("a"), false);                  // default mode: accordion
  st.mode = "multi";
  add(st, "b");
  assert.equal(st.open.has("b"), true);
});

test("applyMetaToSlots builds controls once the plugin data is there and asks for patch values", () => {
  const st = createState();
  ensureSlot(st, io, "a", "urn:a", 0, 0);
  assert.equal(st.slots.get("a").controls.size, 0);
  st.meta.set("urn:a", { name: "A", brand: "B", ports: { control: { input: [{ symbol: "g", name: "G", ranges: { minimum: 0, maximum: 1, default: 0.5 }, properties: [], scalePoints: [], units: { symbol: "" } }] } }, parameters: [{ uri: "urn:p", label: "P", type: "http://lv2plug.in/ns/ext/atom#Float", ranges: { minimum: 0, maximum: 1, default: 0 }, properties: [] }] });
  applyMetaToSlots(st, "urn:a", io);
  assert.ok(st.slots.get("a").controls.has("g"));
});
