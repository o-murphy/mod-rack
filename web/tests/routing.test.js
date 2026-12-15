// The routing core against the golden vectors made by the real Python code (tests/gen_routing_golden.py -> tests/golden/routing.json).
// Python is the reference: a failure here means routing.ts differs from rack.py.
// ROUTING_GOLDEN=<file> checks another file of the same shape (tests/routing_diff.py writes random ones).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GRID, sortSlots, normalize, moveSlot, insertionCoords, newRowCoords, connectionPairs, chainConnections, diffConnections, planChain } from "../src/core/routing.ts";

const golden = JSON.parse(readFileSync(process.env.ROUTING_GOLDEN || join(import.meta.dirname, "../../tests/golden/routing.json"), "utf8"));
const byKind = (k) => golden.cases.filter((c) => c.kind === k);

test("golden: the grid constants are the same", () => assert.deepEqual(GRID, golden.constants));
test("golden: every routing mode is covered", () => assert.deepEqual(golden.modes, ["linear", "hard_bypass", "tripple_track", "patchbay"]));

test("golden chain: signal order (row clustering)", () => {
  for (const c of byKind("chain")) assert.deepEqual(sortSlots(c.snapshot.slots).map((s) => s.label), c.expected.order, c.name);
});
test("golden chain: normalized layout", () => {
  for (const c of byKind("chain")) assert.deepEqual(normalize(c.snapshot.slots), c.expected.layout, c.name);
});
test("golden chain: connections in every routing mode", () => {
  for (const c of byKind("chain")) {
    const ordered = sortSlots(c.snapshot.slots);
    for (const mode of golden.modes) assert.deepEqual(chainConnections(ordered, c.snapshot.hw_in, c.snapshot.hw_out, mode), c.expected.connections[mode], `${c.name} / ${mode}`);
  }
});
test("golden pairs: ordered (output, input) pairs", () => {
  for (const c of byKind("pairs")) assert.deepEqual(connectionPairs(c.inputs, c.outputs, c.join_inputs, c.join_outputs), c.expected, JSON.stringify([c.inputs.length, c.outputs.length, c.join_inputs, c.join_outputs]));
});
test("golden move: coordinates are handed over in the new order", () => {
  for (const c of byKind("move")) assert.deepEqual(moveSlot(c.slots, c.from, c.to), c.expected, `from ${c.from} to ${c.to}`);
});
test("golden insert / new row: coordinates", () => {
  for (const c of byKind("insert")) assert.deepEqual(insertionCoords(c.slots, c.index), c.expected, `index ${c.index}`);
  for (const c of byKind("new_row")) assert.deepEqual(newRowCoords(c.slots), c.expected);
});

test("golden plan: what to connect / disconnect for the links that exist", () => {
  for (const c of byKind("plan")) {
    const got = planChain(sortSlots(c.snapshot.slots), c.snapshot.hw_in, c.snapshot.hw_out, c.mode, c.current.map(([a, b]) => a + " " + b));
    assert.deepEqual(got, c.expected, `${c.mode} with ${c.current.length} links`);
  }
});

test("order: the case that the old (y, x, label) sort got wrong", () => {
  const a = { label: "A", x: 500, y: 100 }, b = { label: "B", x: 150, y: 150 };
  assert.deepEqual(sortSlots([a, b]).map((s) => s.label), ["B", "A"]);
});
test("diffConnections: only the difference is sent", () => {
  const d = diffConnections([["a/out", "b/in"], ["b/out", "c/in"]], ["a/out b/in", "x/out y/in"]);
  assert.deepEqual(d, { connect: [["b/out", "c/in"]], disconnect: [["x/out", "y/in"]] });
});
