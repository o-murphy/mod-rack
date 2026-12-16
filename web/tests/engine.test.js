// Replays tests/golden/engine.json (written by the real Python Rack: tests/gen_engine_golden.py) through the TypeScript engine.
// The recorded stream (MOD messages, Rack calls, with virtual times) goes in; the commands the engine sends, its final state and
// every order-changed emission must be exactly what Python did.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHarness } from "./engine-harness.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const golden = JSON.parse(readFileSync(process.env.ENGINE_GOLDEN || root + "tests/golden/engine.json", "utf8"));

async function replay(c) {
  const h = createHarness(c, golden);
  const { clock, rack, commands, emits } = h;
  try { await rack.init(); } catch (e) { return { initError: e.message }; }
  for (const op of c.ops) {
    await clock.advanceTo(op.t);
    if (op.open) h.openSocket();
    else if (op.close) h.closeSocket();
    else if (op.ws !== undefined) h.ws(op.ws);
    else await h.call(op.call[0], ...op.call.slice(1));
    await h.settle();
  }
  await clock.advanceTo(c.end);
  await h.settle();

  const hw = (h) => ({ audio: h.audioPorts, midi: h.midiPorts, cv: h.cvPorts });
  const state = {
    slots: rack.slots.map((s) => ({ label: s.label, x: s.x, y: s.y, bypassed: s.bypassed, controls: Object.fromEntries([...s.controls].map(([k, v]) => [k, v.value])) })),
    connections: [...rack.connections].sort(),
    hw_in: hw(rack.inputSlot), hw_out: hw(rack.outputSlot),
    loading: rack.loading, normalizing: rack.normalizing,
  };
  return { commands, emits, state };
}

// Python's repr of a float that is whole: 120.0 is 120 in JSON as well, so numbers compare as numbers
for (const c of golden.cases) {
  test(`engine: ${c.name}`, async () => {
    const got = await replay(c);
    if (c.init_error !== undefined) return assert.equal(got.initError, c.init_error);       // Orchestrator.__init__ raises ValueError
    assert.deepEqual(got.commands, c.commands);
    assert.deepEqual(got.emits, c.emits);
    assert.deepEqual(got.state, c.state);
  });
}
