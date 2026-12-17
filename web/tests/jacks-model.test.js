// The Jacks model (core/jacks-model.ts) on a chain recorded from a live MOD 0.14.4 (tests/live/jacks-fixture.ts) and on small synthetic cases.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildJacks, hwShort, jackShort } from "../src/core/jacks-model.ts";
import { buildGraph } from "../src/core/graph-model.ts";

const fx = JSON.parse(readFileSync(new URL("./fixtures/jacks-live.json", import.meta.url), "utf8"));
const stOf = (f = fx) => ({
  hw: new Map(Object.entries(f.hw)),
  slots: new Map(f.slots.map((s) => [s.label, s])),
  meta: new Map(Object.entries(f.meta)),
  edges: new Set(f.edges),
});
const jacks = (plate, side) => plate[side].map((j) => `${j.kind}:${j.short}`);

test("the live chain: plates in rack order between the two hardware plates", () => {
  const m = buildJacks(stOf(), fx.labels);
  assert.deepEqual(m.plates.map((p) => p.id), ["hw_in", ...fx.labels, "hw_out"]);
  assert.deepEqual(m.dangling, []);
  const by = Object.fromEntries(m.plates.map((p) => [p.id, p]));
  // hardware: capture jacks are outputs, playback jacks are inputs; audio before MIDI, numbers in natural order
  assert.deepEqual(by.hw_in.ins, []);
  assert.deepEqual(by.hw_in.outs.map((j) => j.path), ["capture_1", "capture_2", "midi_merger_out"]);
  assert.deepEqual(by.hw_out.ins.map((j) => j.path), ["playback_1", "playback_2", "midi_broadcaster_in"]);
  assert.equal(by.hw_in.outs[0].short, "1");
  // plugins: mono in / mono out, 1 -> 3, stereo, MIDI, CV
  assert.equal(by.wah.ins.length, 1); assert.equal(by.wah.outs.length, 1);
  assert.equal(by.chorus.ins.length, 1); assert.equal(by.chorus.outs.length, 3);
  assert.equal(by.mverb.ins.length, 2); assert.equal(by.mverb.outs.length, 2);
  assert.deepEqual(by.dup.ins.map((j) => j.kind), ["midi"]); assert.deepEqual(by.dup.outs.map((j) => j.kind), ["midi"]);
  assert.ok(by.lfo.outs.some((j) => j.kind === "cv")); assert.ok(by.vcf.ins.some((j) => j.kind === "cv"));
  for (const p of m.plates) for (const j of [...p.ins, ...p.outs]) assert.equal(j.ghost, false, j.path);
});

test("the live chain: one cable per connection, with their kinds and groups", () => {
  const m = buildJacks(stOf(), fx.labels);
  assert.equal(m.cables.length, fx.edges.length);
  assert.deepEqual(m.cables.map((c) => c.from + " " + c.to).sort(), [...fx.edges].sort());
  const c = (from) => m.cables.find((x) => x.from === from);
  assert.equal(c("capture_1").kind, "audio");
  assert.equal(c("midi_merger_out").kind, "midi");
  assert.equal(c("lfo/output").kind, "cv");
  assert.equal(m.cables.every((x) => !x.mixed), true);
  // chorus -> mverb: three cables of one group (audio); the others are alone
  const g = m.cables.filter((x) => x.group === "chorus>mverb>audio");
  assert.equal(g.length, 3);
  assert.deepEqual(g.map((x) => x.groupIndex), [0, 1, 2]); assert.ok(g.every((x) => x.groupSize === 3));
  assert.equal(c("capture_1").groupSize, 1);
  // mverb out 1 and synth out both feed playback_1: a mix; mverb in 1 takes two cables from the chorus
  const by = Object.fromEntries(m.plates.map((p) => [p.id, p]));
  assert.equal(by.hw_out.ins[0].links, 2);
  assert.equal(by.mverb.ins[0].links, 2); assert.equal(by.mverb.ins[1].links, 1);
  assert.equal(by.wah.outs[0].links, 1);
});

test("jacks are in port order, audio then MIDI then CV, and carry the port's short name", () => {
  const st = stOf();
  st.meta.set("u", { ports: {
    cv: { input: [{ symbol: "c", index: 5, name: "Cutoff" }], output: [] },
    midi: { input: [{ symbol: "m", index: 4, name: "MIDI in" }], output: [] },
    audio: { input: [{ symbol: "r", index: 1, name: "Right", shortName: "R" }, { symbol: "l", index: 0, name: "Left", shortName: "L" }, { symbol: "x", index: 2, name: "Extra" }], output: [{ symbol: "o", index: 3, name: "Out", valid: false }] },
  } });
  st.slots.set("p", { label: "p", uri: "u", name: "Plug" });
  const m = buildJacks(st, ["p"]);
  const p = m.plates.find((x) => x.id === "p");
  assert.deepEqual(jacks(p, "ins"), ["audio:L", "audio:R", "audio:3", "midi:M", "cv:CV"]);
  assert.deepEqual(p.outs, []);                                                    // an invalid port is skipped
  assert.equal(p.label, "Plug");
  assert.equal(p.ins[0].name, "Left");
});

test("disabled ports (router config), ghost ports (metadata missing), dangling connections", () => {
  const st = stOf();
  st.edges.add("wah/unknown_port chorus/in");                                       // a port that the metadata does not list
  st.edges.add("gone/out mverb/lv2_audio_in_2");                                    // a plugin that is not in the rack
  st.edges.add("capture_9 wah/in");                                                 // a hardware port MOD never announced
  const m = buildJacks(st, fx.labels, { disabled: { hardware: ["capture_2"], plugins: { [fx.slots.find((s) => s.label === "wah").uri]: ["in"] } } });
  const by = Object.fromEntries(m.plates.map((p) => [p.id, p]));
  assert.equal(by.hw_in.outs.find((j) => j.path === "capture_2").disabled, true);
  assert.equal(by.hw_in.outs.find((j) => j.path === "capture_1").disabled, false);
  assert.equal(by.wah.ins[0].disabled, true); assert.equal(by.wah.outs[0].disabled, false);
  const ghost = by.wah.outs.find((j) => j.path === "wah/unknown_port");
  assert.ok(ghost && ghost.ghost && ghost.kind === "audio");
  assert.deepEqual(m.dangling.sort(), ["capture_9 wah/in", "gone/out mverb/lv2_audio_in_2"]);
  assert.equal(m.cables.length, fx.edges.length + 1);
  // the disabled map may be a Map as well
  const m2 = buildJacks(stOf(), fx.labels, { disabled: { plugins: new Map([[fx.slots[0].uri, ["out"]]]) } });
  assert.equal(m2.plates[1].outs[0].disabled, true);
});

test("an edge whose ends are of different kinds keeps the source kind and is marked mixed", () => {
  const st = stOf();
  st.edges = new Set(["capture_1 dup/midiin"]);
  const m = buildJacks(st, fx.labels);
  assert.equal(m.cables.length, 1);
  assert.equal(m.cables[0].kind, "audio"); assert.equal(m.cables[0].mixed, true);
});

test("an empty rack: the two hardware plates only; labels without a slot are skipped", () => {
  const st = { hw: new Map(), slots: new Map(), meta: new Map(), edges: new Set() };
  const m = buildJacks(st, ["nope"]);
  assert.deepEqual(m.plates.map((p) => p.id), ["hw_in", "hw_out"]);
  assert.deepEqual(m.cables, []);
});

test("short labels: the port's own short name when it is short, else its number, else the kind's tag", () => {
  assert.equal(hwShort("capture_12"), "12");
  assert.equal(hwShort("midi_merger_out", "midi"), "M");
  assert.equal(hwShort("cv_in", "cv"), "CV");
  assert.equal(jackShort("In", 1, 1, "audio"), "In");
  assert.equal(jackShort("Input", 1, 1, "audio"), "");               // a lone audio port: the colour says it
  assert.equal(jackShort("Audio Input 2", 2, 4, "audio"), "2");
  assert.equal(jackShort("", 1, 1, "midi"), "M");
  assert.equal(jackShort(" ", 3, 5, "cv"), "3");
});

test("parity with the Graph: the same plate-to-plate links per kind (J4)", () => {
  const st = stOf();
  const hw = (id, kind) => (id === "hw_in" ? (kind === "midi" ? "MIDI IN" : "IN") : id === "hw_out" ? (kind === "midi" ? "MIDI OUT" : "OUT") : id);
  const fromJacks = new Set(buildJacks(st, fx.labels).cables.map((c) => `${hw(c.fromPlate, c.kind)}>${hw(c.toPlate, c.kind)}>${c.kind}`));
  const fromGraph = new Set(buildGraph(st, fx.labels).edges.map(([a, b, k]) => `${a}>${b}>${k}`));
  assert.deepEqual([...fromJacks].sort(), [...fromGraph].sort());
});

test("patchbay-style edges: fan-out and a mix agree with the Graph; a feedback link is still a cable (the Graph's levels give up on loops)", () => {
  const hw = (id, kind) => (id === "hw_in" ? (kind === "midi" ? "MIDI IN" : "IN") : id === "hw_out" ? (kind === "midi" ? "MIDI OUT" : "OUT") : id);
  const pairs = (m) => new Set(m.cables.map((c) => `${hw(c.fromPlate, c.kind)}>${hw(c.toPlate, c.kind)}>${c.kind}`));
  const f1 = { ...fx, edges: [...fx.edges, "capture_1 chorus/in", "wah/out mverb/lv2_audio_in_1"] };
  const m1 = buildJacks(stOf(f1), f1.labels);
  const g1 = new Set(buildGraph(stOf(f1), f1.labels).edges.map(([a, b, k]) => `${a}>${b}>${k}`));
  assert.deepEqual([...pairs(m1)].sort(), [...g1].sort());
  assert.ok(pairs(m1).has("IN>chorus>audio") && pairs(m1).has("wah>mverb>audio"));
  assert.equal(m1.cables.length, fx.edges.length + 2);
  const f2 = { ...f1, edges: [...f1.edges, "mverb/lv2_audio_out_1 wah/in"] };
  const m2 = buildJacks(stOf(f2), f2.labels);
  assert.ok(pairs(m2).has("mverb>wah>audio"));
  assert.equal(m2.cables.length, fx.edges.length + 3);
  assert.deepEqual(m2.dangling, []);
});
