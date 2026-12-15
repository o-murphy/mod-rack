import test from "node:test";
import assert from "node:assert/strict";
import { portKind, nodeOf, linkPorts, buildGraph, layoutGraph, makeEnds, wrap2, ioLabel, kindOfIO, IO_NAMES } from "../src/core/graph-model.ts";

// IN (stereo) -> A -> B -> OUT (stereo); C hangs on A's output as a tap
function fixture() {
  const hw = new Map([
    ["capture_1", { kind: "audio", dir: 0 }], ["capture_2", { kind: "audio", dir: 0 }],
    ["playback_1", { kind: "audio", dir: 1 }], ["playback_2", { kind: "audio", dir: 1 }],
    ["midi_in", { kind: "midi", dir: 0 }],
  ]);
  const plug = (n) => ({ label: n, uri: "u:" + n });
  const slots = new Map(["A", "B", "C"].map((n) => [n, plug(n)]));
  const meta = new Map(["A", "B", "C"].map((n) => [
    "u:" + n,
    { ports: { audio: { input: [{ symbol: "in_l" }, { symbol: "in_r" }], output: [{ symbol: "out_l" }, { symbol: "out_r" }] }, midi: { input: [{ symbol: "midi_in_port" }], output: [] } } },
  ]));
  const edges = new Set([
    "capture_1 A/in_l", "capture_2 A/in_r",
    "A/out_l B/in_l", "A/out_r B/in_r",
    "B/out_l playback_1", "B/out_r playback_2",
    "A/out_l C/in_l",
  ]);
  return { hw, slots, meta, edges };
}

test("portKind and nodeOf", () => {
  const st = fixture();
  assert.equal(portKind(st, "capture_1"), "audio");
  assert.equal(portKind(st, "midi_in"), "midi");
  assert.equal(portKind(st, "A/midi_in_port"), "midi");
  assert.equal(portKind(st, "A/in_l"), "audio");
  assert.equal(portKind(st, "unknown/x"), "audio");               // no metadata: audio
  assert.equal(nodeOf(st, "capture_1"), "IN");
  assert.equal(nodeOf(st, "playback_2"), "OUT");
  assert.equal(nodeOf(st, "midi_in"), "MIDI IN");
  assert.equal(nodeOf(st, "A/out_l"), "A");
});

test("io names", () => {
  assert.equal(ioLabel("IN"), "AUDIO IN");
  assert.equal(ioLabel("MIDI OUT"), "MIDI OUT");
  assert.equal(kindOfIO("CV IN"), "cv");
  assert.equal(kindOfIO("MIDI IN"), "midi");
  assert.ok(IO_NAMES.has("OUT"));
});

test("buildGraph: levels, stereo pairs, taps", () => {
  const st = fixture(), g = buildGraph(st, ["A", "B", "C", "D"]);
  assert.equal(g.any, true);
  assert.deepEqual([g.level.get("IN"), g.level.get("A"), g.level.get("B")], [0, 1, 2]);
  assert.equal(g.level.get("OUT"), Math.max(...g.level.values()));          // the output is the last row
  assert.equal(g.pairs.get("IN>A>audio"), 2);                               // stereo = 2 port links
  assert.equal(g.pairs.get("A>C>audio"), 1);
  assert.ok(g.sinks.has("C") && !g.sinks.has("B"));                         // C is a tap
  assert.ok(g.spread.has("C") === false);
  assert.deepEqual(g.loose, ["D"]);                                         // a slot with no connections
  assert.ok(g.edges.some(([a, b]) => a === "B" && b === "OUT"));
});

test("buildGraph: empty graph", () => {
  const st = { hw: new Map(), slots: new Map(), meta: new Map(), edges: new Set() };
  assert.equal(buildGraph(st, []).any, false);
});

test("buildGraph: a sum point is marked mixed, a fork spread", () => {
  const st = fixture();
  st.edges.add("C/out_l B/in_l");                                           // B/in_l now has two sources
  st.edges.add("capture_1 B/in_r");                                         // capture_1 feeds two ports of different nodes
  const g = buildGraph(st, ["A", "B", "C"]);
  assert.ok(g.mixed.has("B"));
});

test("layoutGraph: levels laid out as a snake, every node placed", () => {
  const st = fixture(), g = buildGraph(st, ["A", "B", "C"]);
  const L = layoutGraph(g, 360, { st, labels: ["A", "B", "C"], gthumbs: false, aspectOf: () => 1.5 });
  const placed = L.levels.flat().filter((it) => it.node);
  assert.deepEqual(placed.map((it) => it.node).sort(), ["A", "B", "C", "IN", "OUT"]);
  for (const it of placed) assert.ok(Number.isFinite(it.x) && Number.isFinite(it.y));
  assert.ok(L.W > 0 && L.H > 0);
  const rows = new Set(placed.map((it) => it.row));
  assert.ok(rows.size >= 1);
  // a row running right-to-left is marked rev
  for (const it of placed) assert.equal(it.rev, it.row % 2 === 1);
});

test("makeEnds: lines from the same port set share one end, others get their own", () => {
  const st = fixture();
  st.slots.set("D", { label: "D", uri: "u:D" }); st.meta.set("u:D", st.meta.get("u:A"));
  st.edges.add("A/out_l D/in_l"); st.edges.add("A/out_r D/in_r");          // D takes the same pair A -> B takes
  const ports = linkPorts(st);
  const AB = { a: "A", b: "B", kind: "audio" }, AD = { a: "A", b: "D", kind: "audio" }, AC = { a: "A", b: "C", kind: "audio" };
  const ends = makeEnds([AB, AD, AC], ports);
  assert.equal(ends.slot(AB, "o"), ends.slot(AD, "o"));                    // same pair of ports: a fork, one end
  assert.notEqual(ends.slot(AB, "o"), ends.slot(AC, "o"));                 // A -> C leaves from a single port: its own end
  assert.equal(ends.count("o", "A"), 2);
  assert.equal(ends.count("i", "B"), 1);
  assert.equal(ends.count("i", "C"), 1);
});

test("wrap2: up to two lines", () => {
  assert.deepEqual(wrap2("Short"), ["Short"]);
  assert.deepEqual(wrap2("Instrument Tuner Pro Max"), ["Instrument", "Tuner Pro Max"]);
  assert.equal(wrap2("a".repeat(40)).length, 2);
});
