// `mod-rack config` (src/node/config-gen.ts) against tests/golden/configgen.json, made by running the real Python command.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync, mkdtempSync, mkdirSync, readdirSync, statSync, readFileSync as rd } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configGen, withTomlSuffix } from "../src/node/config-gen.ts";
import { sink } from "../src/node/logger.ts";

const golden = JSON.parse(readFileSync(new URL("../../tests/golden/configgen.json", import.meta.url), "utf8"));
const realWrite = sink.write;
sink.write = () => {};
test.after(() => { sink.write = realWrite; });

async function fakeMod(plugins, fail) {
  const server = createServer((req, res) => {
    if (req.url === "/") { res.statusCode = 302; res.setHeader("Location", "/?v=1.0"); return res.end(); }
    if (req.url.startsWith("/effect/list")) {
      if (fail) { res.statusCode = 500; return res.end(); }
      res.setHeader("Content-Type", "application/json"); return res.end(JSON.stringify(plugins));
    }
    res.end("true");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

function walk(dir, base = dir, out = {}) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, base, out); else out[p.slice(base.length + 1)] = rd(p, "utf8");
  }
  return out;
}

golden.cases.forEach((c, i) => {
  test(`config case ${i}: ${JSON.stringify(c.argv)}${c.error ? " (MOD error)" : ""}`, async () => {
    if (c.error) return;                                            // Python raised inside a fake client; a failing MOD is covered below
    const mod = await fakeMod(c.plugins);
    const cwd = process.cwd(), dir = mkdtempSync(join(tmpdir(), "modrack-cfg-"));
    const o = { out: "", err: "" };
    // the case's server URLs point at the fake MOD; the default one is added when the case has none
    const given = c.argv.filter((a) => /^http:/.test(a));
    const argv = given.length ? c.argv.map((a) => (/^http:/.test(a) ? mod.url + (a.endsWith("/") ? "/" : "") : a)) : ["-s", mod.url, ...c.argv];
    const back = (s) => (given.length ? s.replaceAll(mod.url, given[0].replace(/\/$/, "")) : s.replaceAll(mod.url, "http://127.0.0.1:18181"));
    try {
      process.chdir(dir);
      for (const d of c.mkdir ?? []) mkdirSync(d);
      const code = await configGen(argv, { stdout: { write: (s) => { o.out += s; } }, stderr: { write: (s) => { o.err += s; } } });
      assert.equal(code, c.code);
      assert.equal(o.out, c.stdout);
      assert.equal(back(o.err), c.stderr);
      assert.deepEqual(Object.fromEntries(Object.entries(walk(dir)).map(([k, v]) => [k, back(v)])), c.files);
    } finally { process.chdir(cwd); await mod.close(); }
  });
});

test("a MOD that cannot list its plugins is an error, nothing is written", async () => {
  const mod = await fakeMod([], true);
  const cwd = process.cwd(), dir = mkdtempSync(join(tmpdir(), "modrack-cfg-"));
  const o = { err: "" };
  try {
    process.chdir(dir);
    const code = await configGen(["-s", mod.url], { stdout: { write() {} }, stderr: { write: (s) => { o.err += s; } } });
    assert.equal(code, 2);
    assert.match(o.err, /mod-rack config: error: 'NoneType' object is not iterable\n$/);
    assert.deepEqual(walk(dir), {});
  } finally { process.chdir(cwd); await mod.close(); }
});

test("with_suffix", () => {
  for (const [a, b] of [["config", "config.toml"], ["a.b.c", "a.b.toml"], ["x.txt", "x.toml"], [".hidden", ".hidden.toml"], ["d/a.", "d/a..toml"], ["d.e/f", "d.e/f.toml"]]) assert.equal(withTomlSuffix(a), b);
});
