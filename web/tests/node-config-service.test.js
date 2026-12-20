// The config service (src/node/config-service.ts) against what the real RackWSServer did (tests/golden/wsserver.json, tests/gen_wsserver_golden.py):
// the same MOD events and client frames go in; every client must get the same JSON, the rack must send the same commands to MOD, the same files must be written.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createHarness } from "./engine-harness.js";
import { createConfigService, ProtocolCrash } from "../src/node/config-service.ts";

const golden = JSON.parse(readFileSync(new URL("./golden/", import.meta.url).pathname + "wsserver.json", "utf8"));

function files(dir, base = dir) {
  const out = {};
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) Object.assign(out, files(p, base)); else out[relative(base, p)] = readFileSync(p, "utf8");
  }
  return out;
}

for (const sc of golden.scenarios) {
  test(`config service: ${sc.name}`, async () => {
    const cwd = process.cwd(), tmp = mkdtempSync(join(tmpdir(), "wsgolden-"));
    process.chdir(tmp);
    try {
      for (const [rel, text] of Object.entries(sc.files)) { mkdirSync(join(tmp, rel, ".."), { recursive: true }); writeFileSync(join(tmp, rel), text); }
      const h = createHarness({ config: sc.config, mode: "manager" }, golden, { echo: true });
      await h.rack.init();
      // the golden is the Python service, which read the hardware / plugin settings once: hide the live refresh (tests/live-config.test.js covers it)
      const rack = new Proxy(h.rack, { get: (t, k) => (k === "refreshConfig" ? undefined : t[k]) });
      const service = createConfigService({ rack, configPath: sc.config_path, defaultConfigPath: "/nonexistent/config_example.toml" });
      const clients = new Map();                      // id -> frames received in this step
      let seen = 0;
      for (const [i, step] of sc.steps.entries()) {
        const where = `${sc.name} #${i} ${step.op} ${step.raw ?? step.ws ?? ""}`;
        await h.clock.advanceTo(step.t);
        for (const frames of clients.values()) frames.length = 0;
        const closed = [];
        if (step.op === "open") h.openSocket();
        else if (step.op === "mod") h.ws(step.ws);
        else if (step.op === "call") await h.call(step.call[0], ...step.call.slice(1));
        else if (step.op === "connect") clients.set(step.client, service.connect());
        else if (step.op === "disconnect") clients.delete(step.client);
        else if (step.op === "send") {
          try {
            const out = service.handle(step.raw);
            clients.get(step.client).push(...out.reply);
            for (const frames of clients.values()) frames.push(...out.broadcast);
          } catch (e) {
            if (!(e instanceof ProtocolCrash)) throw e;
            closed.push(step.client); clients.delete(step.client);
          }
        }
        await h.settle();
        const got = {};
        for (const [cid, frames] of clients) if (frames.length) got[cid] = frames.map((f) => JSON.parse(f));
        const want = Object.fromEntries(Object.entries(step.received).map(([cid, fr]) => [cid, fr.map((f) => JSON.parse(f))]));
        // a client that connected in this step: its frames are what connect() returned (kept in the map until the next step)
        assert.deepEqual(got, want, where);
        assert.deepEqual(h.commands.slice(seen), step.commands, where + " commands");
        assert.deepEqual(closed, step.closed ?? [], where + " closed");
        seen = h.commands.length;
      }
      assert.deepEqual(files(tmp), sc.written);
    } finally { process.chdir(cwd); rmSync(tmp, { recursive: true, force: true }); }
  });
}
