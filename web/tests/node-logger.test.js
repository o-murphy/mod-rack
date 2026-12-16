// The Node logger (src/node/logger.ts) against the vectors the real Python `logging` setup produced (tests/golden/logger.json, tests/gen_logger_golden.py).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { logger, sink, truncate, ColorPrint, INFO, DEBUG, NOTSET } from "../src/node/logger.ts";

const golden = JSON.parse(readFileSync(new URL("../../tests/golden/logger.json", import.meta.url), "utf8"));
const LEVEL = { DEBUG: 10, INFO: 20, WARNING: 30, ERROR: 40, CRITICAL: 50 };

function capture(fn) {
  const old = sink.write; let out = "";
  sink.write = (line) => { out += line + "\n"; };
  try { fn(); } finally { sink.write = old; }
  return out;
}

test("log lines match Python's, for every root level", () => {
  for (const c of golden.cases) {
    logger.setLevel(LEVEL[c.root_level]);
    for (const [name, lvl] of Object.entries(c.child_level || {})) logger.getChild(name).setLevel(LEVEL[lvl]);
    for (const s of c.steps) {
      const got = capture(() => logger.getChild(s.name)[s.level](s.msg, ...s.args));
      assert.equal(got, s.out, `${c.root_level} ${s.level} ${JSON.stringify(s.msg)} ${JSON.stringify(s.args)}`);
    }
    for (const name of Object.keys(c.child_level || {})) logger.getChild(name).setLevel(NOTSET);
  }
  logger.setLevel(INFO);
});

test("truncate matches Python", () => {
  for (const t of golden.truncate) assert.equal(truncate(t.obj, t.max), t.out, JSON.stringify(t.obj).slice(0, 40));
});

test("ColorPrint prints to stdout and logs at DEBUG (or the given level)", () => {
  logger.setLevel(DEBUG);
  for (const c of golden.colorprint) {
    let stdout = "";
    const cp = new ColorPrint(logger.getChild("mod_rack.rack"), { write: (s) => { stdout += s; } });
    const log = capture(() => cp[c.method]("msg ■ x", ...(c.level ? [INFO] : [])));
    assert.equal(stdout, c.stdout);
    assert.equal(log, c.log);
  }
  logger.setLevel(INFO);
});
