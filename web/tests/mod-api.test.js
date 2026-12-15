import test from "node:test";
import assert from "node:assert/strict";
import { parseWs, stripPrefix, createApi } from "../src/js/mod-api.ts";

test("stripPrefix", () => {
  assert.equal(stripPrefix("/graph/DS1"), "DS1");
  assert.equal(stripPrefix("DS1"), "DS1");
});

test("parseWs: plugin events", () => {
  assert.deepEqual(parseWs("add /graph/DS1 http://x/DS1 150 100 1"), { type: "add", label: "DS1", uri: "http://x/DS1", x: 150, y: 100, bypassed: true });
  assert.deepEqual(parseWs("remove /graph/DS1"), { type: "remove", label: "DS1" });
  assert.deepEqual(parseWs("remove :all"), { type: "removeAll" });
  assert.deepEqual(parseWs("param_set /graph/DS1 Tone 0.5"), { type: "param", label: "DS1", symbol: "Tone", value: 0.5 });
  assert.deepEqual(parseWs("preset /graph/DS1 null"), { type: "preset", label: "DS1", uri: "" });
  assert.deepEqual(parseWs("preset /graph/DS1 http://x#p1"), { type: "preset", label: "DS1", uri: "http://x#p1" });
});

test("parseWs: patch_set keeps spaces in the value", () => {
  assert.deepEqual(parseWs("patch_set /graph/Notes 1 urn:x:text s # a b  c"),
    { type: "patch", label: "Notes", uri: "urn:x:text", vtype: "s", value: "# a b  c" });
});

test("parseWs: transport, stats, graph, unknown", () => {
  assert.deepEqual(parseWs("transport 1 4 120.5 none"), { type: "transport", rolling: true, bpb: 4, bpm: 120.5 });
  assert.deepEqual(parseWs("stats 12.5 3"), { type: "stats", cpu: 12.5, xruns: 3 });
  assert.deepEqual(parseWs("connect /graph/capture_1 /graph/DS1/in"), { type: "connect", src: "capture_1", dst: "DS1/in" });
  assert.equal(parseWs("something_else 1 2"), null);
});

test("createApi: demo slots stay local, no socket means no send", () => {
  const sent = [], logs = [];
  const st = { base: "", ws: null };
  const api = createApi({ st, log: (m) => logs.push(m), isDemo: (l) => l === "demo" });
  assert.equal(api.effectParamSet("demo", "x", 1), false);
  assert.equal(api.effectParamSet("DS1", "Tone", 1), false);          // not connected
  assert.match(logs[0], /not connected/);
  globalThis.WebSocket = { OPEN: 1 };
  st.ws = { readyState: 1, send: (t) => sent.push(t) };
  assert.equal(api.effectBypass("DS1", true), true);
  assert.equal(api.effectPosition("DS1", 10, 20), true);
  assert.deepEqual(sent, ["param_set /graph/DS1/:bypass 1", "plugin_pos /graph/DS1 10 20"]);
});
