// Config.load / write_text(to_toml) on real files (src/node/config-file.ts)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../src/node/config-file.ts";
import { sink } from "../src/node/logger.ts";
import { dumpConfig } from "../src/core/config.ts";

const dir = mkdtempSync(join(tmpdir(), "modrack-cfg-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const TOML = `[rack]\nrouting_mode = "linear"\n[hardware]\ndisable_ports = ["capture_2"]\n[[plugins]]\nname = "Gain"\nuri = "http://x/gain"\ncategory = ["utility"]\n`;

test("a missing file gives the defaults and the Python warning", () => {
  const old = sink.write; const lines = [];
  sink.write = (l) => lines.push(l);
  try {
    const cfg = loadConfig(join(dir, "nope.toml"));
    assert.deepEqual(cfg.plugins, []);
    assert.equal(cfg.rack.routing_mode, "hard_bypass");
  } finally { sink.write = old; }
  assert.equal(lines.length, 1);
  assert.equal(lines[0], `\x1b[33mWARNING\x1b[0m:mod-rack.mod_rack.schema.config:[CONFIG] Config file ${join(dir, "nope.toml")} not found, using defaults`);
});

test("load, save, load again", () => {
  const p = join(dir, "a.toml");
  writeFileSync(p, TOML);
  const cfg = loadConfig(p);
  assert.equal(cfg.rack.routing_mode, "linear");
  assert.deepEqual(cfg.hardware.disable_ports, ["capture_2"]);
  assert.equal(cfg.plugins[0].name, "Gain");
  const q = join(dir, "b.toml");
  saveConfig(q, cfg);
  assert.equal(readFileSync(q, "utf8"), dumpConfig(cfg));
  assert.deepEqual(loadConfig(q), cfg);
});

test("broken TOML and schema errors throw", () => {
  const p = join(dir, "bad.toml");
  writeFileSync(p, "[rack\n");
  assert.throws(() => loadConfig(p));
  writeFileSync(p, `[rack]\nrouting_mode = "nope"\n`);
  assert.throws(() => loadConfig(p));
});
