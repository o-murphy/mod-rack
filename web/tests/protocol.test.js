// Replays tests/golden/protocol.json (written by the real Python client code: tests/gen_protocol_golden.py).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseWs, cmd, rest, isBypassOn, pyFloat, pyInt, pyFloatStr } from "../src/core/protocol.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const golden = JSON.parse(readFileSync(process.env.PROTOCOL_GOLDEN || root + "tests/golden/protocol.json", "utf8"));

// the TypeScript event in the vocabulary of the Python vectors: shared fields only
function shared(ev) {
  if (!ev) return null;
  if (ev.type === "add") { const out = { ...ev }; delete out.bypassed; return out; }                                    // the initial bypass flag is read by the UI only
  if (ev.type === "param" && ev.symbol === ":bypass") return { type: "param", symbol: ":bypass", label: ev.label, bypassed: isBypassOn(ev.value) };
  if (ev.type === "hwPort" && ev.dir !== 0 && ev.dir !== 1) return { ...ev, dir: "unknown" };
  return ev;
}

for (const c of golden.parse) {
  test(`parse ${JSON.stringify(c.message)}`, () => assert.deepEqual(shared(parseWs(c.message)), c.event));
}
for (const c of golden.not_modelled) {
  test(`not modelled ${JSON.stringify(c.message)} (Python: ${c.python})`, () => assert.equal(parseWs(c.message), null));
}

const wsCall = {
  param_set: (a) => cmd.paramSet(...a), bypass: (a) => cmd.bypass(...a), plugin_pos: (a) => cmd.pluginPos(...a),
};
for (const c of golden.ws) {
  test(`ws command ${c.call} ${JSON.stringify(c.args)}`, () => assert.equal(wsCall[c.call](c.args), c.command));
}

const restCall = {
  effect_list: () => rest.effectList(), effect_get: (a) => rest.effectGet(a[0], "V1"), effect_image: (a) => rest.effectImage(...a),
  effect_add: (a) => rest.effectAdd(...a), effect_remove: (a) => rest.effectRemove(...a), effect_connect: (a) => rest.effectConnect(...a),
  effect_disconnect: (a) => rest.effectDisconnect(...a), effect_param_set: (a) => rest.effectParamSet(...a), effect_bypass: (a) => rest.effectBypass(...a),
  effect_preset_load: (a) => rest.effectPresetLoad(...a), effect_position: (a) => rest.effectPosition(...a), ping: () => rest.ping(), reset: () => rest.reset(),
};
for (const c of golden.rest) {
  test(`rest ${c.call} ${JSON.stringify(c.args)}`, () => {
    const r = restCall[c.call](c.args);
    assert.equal(r.method, c.method);
    assert.equal(r.path, c.path);
    if (c.method === "GET") assert.deepEqual(r.params || {}, c.params); else assert.equal(r.body, c.body);
  });
}

test("number helpers read like Python", () => {
  assert.equal(pyFloat("1e3"), 1000); assert.equal(pyFloat(".5"), 0.5); assert.ok(Number.isNaN(pyFloat("1x"))); assert.ok(Number.isNaN(pyFloat(undefined)));
  assert.equal(pyFloat("-inf"), -Infinity);
  assert.equal(pyInt("-4"), -4); assert.ok(Number.isNaN(pyInt("1.5"))); assert.ok(Number.isNaN(pyInt("")));
  assert.equal(pyFloatStr(150), "150.0"); assert.equal(pyFloatStr(-20.25), "-20.25");
});

test("the TS-only events keep working (the UI needs them)", () => {
  assert.deepEqual(parseWs("transport 1 4 120.5 none"), { type: "transport", rolling: true, bpb: 4, bpm: 120.5 });
  assert.deepEqual(parseWs("preset /graph/DS1 null"), { type: "preset", label: "DS1", uri: "" });
  assert.deepEqual(parseWs("patch_set /graph/Notes 1 urn:x:text s # a b  c"), { type: "patch", label: "Notes", uri: "urn:x:text", vtype: "s", value: "# a b  c" });
  assert.deepEqual(parseWs("add /graph/DS1 http://x 150 100 1"), { type: "add", label: "DS1", uri: "http://x", x: 150, y: 100, bypassed: true });
});

// ---- transport helpers, same vectors file ----
import { interpretResponse, wsUrlFromBase, fileServerUrl } from "../src/core/transport.ts";
for (const c of golden.response) {
  test(`response ${c.status} ${JSON.stringify(c.text)}`, () => assert.deepEqual(interpretResponse(c.status, c.text), c.result));
}
for (const c of golden.ws_url) test(`ws url of ${c.base}`, () => assert.equal(wsUrlFromBase(c.base), c.ws_url));
for (const c of golden.file_url) test(`file server url of ${c.base} ${c.path}`, () => assert.equal(fileServerUrl(c.base, c.path), c.url));
