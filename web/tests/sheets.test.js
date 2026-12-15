import test from "node:test";
import assert from "node:assert/strict";
import { TR, clampBpm, clampBpb, transportLabel } from "../src/js/sheets.ts";

test("transport limits are MOD's", () => {
  assert.deepEqual(TR, { bpm: [20, 280], bpb: [1, 16] });
  assert.equal(clampBpm(5), 20);
  assert.equal(clampBpm(999), 280);
  assert.equal(clampBpm(120.04), 120);                // one decimal
  assert.equal(clampBpm(120.06), 120.1);
  assert.equal(clampBpb(0), 1);
  assert.equal(clampBpb(20), 16);
  assert.equal(clampBpb(7), 7);
});

test("transportLabel", () => {
  assert.equal(transportLabel({ rolling: true, bpm: 120, bpb: 4 }), "▶ 120.0 BPM · 4/4");
  assert.equal(transportLabel({ rolling: false, bpm: 90.5, bpb: 3 }), "■ 90.5 BPM · 3/4");
});
