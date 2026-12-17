// Builds a mixed chain on a live MOD by hand (mono, stereo, 1 -> 3, MIDI, CV, a mix into one input) and records what the Jacks view needs:
// the hardware ports, the plugins and their port metadata, and the connections, exactly as MOD announces them.
//   node tests/live/jacks-fixture.ts > tests/fixtures/jacks-live.json        (MOD on :18181, empty pedalboard)
import { parseWs } from "../../src/js/mod-api.ts";
const base = "http://127.0.0.1:18181";
const w = (ms: number) => new Promise((r) => setTimeout(r, ms));
const get = async (path: string) => (await fetch(base + path)).text();
const URI = {
  wah: "http://drobilla.net/plugins/fomp/autowah", chorus: "http://drobilla.net/plugins/fomp/triple_chorus", mverb: "http://distrho.sf.net/plugins/MVerb",
  synth: "http://gareus.org/oss/lv2/b_synth", dup: "http://gareus.org/oss/lv2/midifilter#mididup", lfo: "http://github.com/blablack/ams-lv2/lfo2_freq", vcf: "http://github.com/blablack/ams-lv2/vcf",
};
await get("/reset"); await w(500);

const slots: Record<string, string> = {}, hw: Record<string, { kind: string; dir: number }> = {}, edges = new Set<string>();
const ws = new WebSocket("ws://127.0.0.1:18181/websocket");
ws.onmessage = (e) => {
  const ev: any = parseWs(String(e.data));
  if (!ev) return;
  if (ev.type === "add") slots[ev.label] = ev.uri;
  if (ev.type === "hwPort") hw[ev.path] = { kind: ev.kind, dir: ev.dir };
  if (ev.type === "connect") edges.add(ev.src + " " + ev.dst);
  if (ev.type === "disconnect") edges.delete(ev.src + " " + ev.dst);
};
await w(1500);
const order: [string, string][] = [["wah", "wah"], ["chorus", "chorus"], ["mverb", "mverb"], ["dup", "dup"], ["synth", "synth"], ["lfo", "lfo"], ["vcf", "vcf"]];
for (const [label, key] of order) { await get(`/effect/add//graph/${label}?uri=${encodeURIComponent(URI[key])}&x=${100 + order.findIndex((o) => o[0] === label) * 10}&y=100`); await w(300); }
const meta: Record<string, any> = {};
for (const uri of Object.values(slots)) meta[uri] = { ports: JSON.parse(await get(`/effect/get?uri=${encodeURIComponent(uri)}&version=0`)).ports };
const portsOf = (label: string, kind: string, dir: string) => meta[slots[label]].ports[kind][dir].map((p: any) => p.symbol);
const link = async (a: string, b: string) => { await get(`/effect/connect//graph/${a},/graph/${b}`); await w(150); };
const [wahIn] = portsOf("wah", "audio", "input"), [wahOut] = portsOf("wah", "audio", "output");
const chIn = portsOf("chorus", "audio", "input"), chOut = portsOf("chorus", "audio", "output");
const mvIn = portsOf("mverb", "audio", "input"), mvOut = portsOf("mverb", "audio", "output");
await link("capture_1", `wah/${wahIn}`);
await link(`wah/${wahOut}`, `chorus/${chIn[0]}`);
await link(`chorus/${chOut[0]}`, `mverb/${mvIn[0]}`);                       // 1 -> 3 spread over a stereo input: out 0 and 2 into L, out 1 into R
await link(`chorus/${chOut[1]}`, `mverb/${mvIn[1]}`);
await link(`chorus/${chOut[2]}`, `mverb/${mvIn[0]}`);                       // two sources into one input (a mix)
await link(`mverb/${mvOut[0]}`, "playback_1");
await link(`mverb/${mvOut[1]}`, "playback_2");
await link("midi_merger_out", `dup/${portsOf("dup", "midi", "input")[0]}`);
await link(`dup/${portsOf("dup", "midi", "output")[0]}`, `synth/${portsOf("synth", "midi", "input")[0]}`);
await link(`synth/${portsOf("synth", "audio", "output")[0]}`, "playback_1");   // a second source into playback_1
await link(`lfo/${portsOf("lfo", "cv", "output")[0]}`, `vcf/${portsOf("vcf", "cv", "input")[0]}`);   // CV
await w(800);
console.log(JSON.stringify({ labels: Object.keys(slots), slots: Object.entries(slots).map(([label, uri]) => ({ label, uri, name: label })), meta, hw, edges: [...edges] }, null, 1));
process.exit(0);
