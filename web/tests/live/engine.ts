// Parity check on a live MOD: the SAME scenario is run once with the TypeScript engine and once with the real Python `Rack`
// (web/tests/live/pydrv.py); a raw WebSocket watcher records what MOD ends up with after each step (links, positions) and the two are diffed.
//   node tests/live/engine.ts [config.toml ...]      MOD=http://127.0.0.1:18181
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createTransport, PYTHON_HEADERS } from "../../src/core/transport.ts";
import { createModClient } from "../../src/core/mod-client.ts";
import { createRack } from "../../src/core/engine.ts";
import { parseConfig } from "../../src/core/config.ts";

const base = process.env.MOD || "http://127.0.0.1:18181";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const URI = { gain: "http://moddevices.com/plugins/mod-devel/Gain", gain2: "http://moddevices.com/plugins/mod-devel/Gain2x2",
  fuzz: "http://guitarix.sourceforge.net/plugins/gx_KnightFuzz_#_KnightFuzz_", comp: "http://invadarecords.com/plugins/lv2/compressor/mono",
  aida: "http://aidadsp.cc/plugins/aidadsp-bundle/rt-neural-generic" };
const q = encodeURIComponent;
const rest = (path: string) => fetch(base + path).then((r) => r.text()).catch(() => "");
const restAdd = (label: string, uri: string, x: number, y: number) => rest(`/effect/add//graph/${label}?x=${x}&y=${y}&uri=${q(uri)}`);

interface Driver { labels(): Promise<string[]>; add(uri: string, x: number, y: number): Promise<unknown>; addAt(uri: string, i: number): Promise<unknown>;
  move(a: number, b: number): Promise<unknown>; remove(label: string): Promise<unknown>; clear(): Promise<unknown>; stop(): Promise<void>; }

async function tsDriver(cfgPath: string): Promise<Driver> {
  const client = createModClient({ transport: createTransport({ baseUrl: base, headers: PYTHON_HEADERS as any }) });
  const rack = createRack({ client, config: parseConfig(readFileSync(cfgPath, "utf8")) });
  await rack.run();
  return { labels: async () => rack.slots.map((s: any) => s.label), add: (u, x, y) => rack.requestAddPlugin(u, x, y), addAt: (u, i) => rack.requestAddPluginAt(u, i),
    move: (a, b) => rack.requestMoveSlot(a, b), remove: (l) => rack.requestRemovePlugin(l), clear: () => rack.clear(), stop: async () => rack.stop() };
}

async function pyDriver(cfgPath: string): Promise<Driver> {
  const p = spawn("uv", ["run", "python", "tests/live/pydrv.py", base, cfgPath], { cwd: new URL("../..", import.meta.url).pathname, stdio: ["pipe", "pipe", "inherit"] });
  const rl = createInterface({ input: p.stdout });
  const waiting: ((v: string) => void)[] = [];
  rl.on("line", (l) => { const m = /@@ok (.*)$/.exec(l); if (m) waiting.shift()?.(m[1]); });
  const call = (line: string) => new Promise<unknown>((res) => { waiting.push((v) => res(JSON.parse(v))); p.stdin.write(line + "\n"); });
  await wait(3000);
  return { labels: async () => (await call("labels")) as string[], add: (u, x, y) => call(`add ${u} ${x} ${y}`), addAt: (u, i) => call(`addat ${u} ${i}`),
    move: (a, b) => call(`move ${a} ${b}`), remove: (l) => call(`remove ${l}`), clear: () => call("clear"), stop: async () => { p.stdin.write("quit\n"); await wait(500); p.kill(); } };
}

// raw watcher: what MOD really holds
function watcher() {
  const names = new Map<string, string>(), count = new Map<string, number>(), edges = new Set<string>(), pos = new Map<string, string>(), kinds = new Map<string, string>();
  const ws = new WebSocket(base.replace(/^http/, "ws") + "/websocket");
  const norm = (path: string) => { const m = /^\/graph\/([^/]+)(\/.*)?$/.exec(path); if (!m) return path; return `/graph/${names.get(m[1]) ?? m[1]}${m[2] ?? ""}`; };
  ws.onmessage = (e) => {
    const t = String(e.data), w = t.split(" ");
    if (w[0] === "add" && w[1].startsWith("/graph/")) { const label = w[1].slice(7), base = label.replace(/_[A-Za-z0-9]{8}$/, ""); const n = (count.get(base) ?? 0) + 1; count.set(base, n); names.set(label, label === base ? label : `${base}#${n}`); pos.set(names.get(label)!, `${Math.round(+w[3])},${Math.round(+w[4])}`); }
    else if (w[0] === "remove" && w[1] === ":all") { edges.clear(); pos.clear(); }
    else if (w[0] === "remove" && w[1]?.startsWith("/graph/")) { const n = names.get(w[1].slice(7)) ?? w[1].slice(7); pos.delete(n); for (const k of [...edges]) if (k.includes(`/graph/${n}/`)) edges.delete(k); }
    else if (w[0] === "connect") edges.add(norm(w[1]) + " -> " + norm(w[2]));
    else if (w[0] === "disconnect") edges.delete(norm(w[1]) + " -> " + norm(w[2]));
    else if (w[0] === "plugin_pos" && w[1]) { const n = names.get(w[1].slice(7)); if (n) pos.set(n, `${Math.round(+w[2])},${Math.round(+w[3])}`); }
  };
  return { snap: () => ({ edges: [...edges].sort(), pos: Object.fromEntries([...pos].sort()) }), reset() { names.clear(); count.clear(); edges.clear(); pos.clear(); }, close: () => ws.close() };
}

async function scenario(make: (cfg: string) => Promise<Driver>, cfg: string) {
  const w = watcher(); await wait(500);
  await rest("/reset"); await wait(3000); w.reset();
  const d = await make(cfg); await wait(2500);
  const out: Record<string, unknown> = {};
  const step = async (name: string, ms = 3000) => { await wait(ms); out[name] = w.snap(); };
  await step("start");
  await restAdd("g1", URI.gain, 150, 100); await wait(1500); await restAdd("f1", URI.fuzz, 650, 100); await wait(1500); await restAdd("g2", URI.gain2, 150, 300); await step("rest-adds", 4000);
  await fetch(base + "/effect/parameter/set/", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "/graph/f1/:bypass/1" }); await step("bypass-f1");
  await d.add(URI.comp, 1150, 100); await step("request-add");
  await d.move(0, 2); await step("move 0->2", 4000);
  const labels = await d.labels(); out["labels-count"] = labels.length;
  if (labels.length > 1) { await d.remove(labels[1]); await step("remove slot1", 4000); }
  await d.addAt(URI.gain, 1); await step("add-at 1", 4000);
  await restAdd("aida", URI.aida, 100, 500); await step("non-whitelisted (removed after debounce)", 4000);
  await d.clear(); await step("clear", 4000);
  await d.stop(); w.close();
  return out;
}

let failed = 0;
for (const cfg of process.argv.slice(2)) {
  console.log(`\n=== ${cfg}`);
  const ts = await scenario(tsDriver, cfg);
  const py = await scenario(pyDriver, cfg);
  for (const k of Object.keys(py)) {
    const a = JSON.stringify(ts[k]), b = JSON.stringify(py[k]);
    if (a === b) console.log(`ok   ${k}  (${Object.keys((py[k] as any).pos ?? {}).length || py[k]} plugins, ${(py[k] as any).edges?.length ?? ""} links)`);
    else { failed++; console.log(`FAIL ${k}\n  ts: ${a}\n  py: ${b}`); }
  }
}
process.exit(failed ? 1 : 0);
