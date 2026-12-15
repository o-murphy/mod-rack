// usage: node livechk.ts <mode>  — compares the live MOD links with what routing.ts wants for the live slots
import { chainConnections, sortSlots } from "../../src/js/routing.ts";
import { parseWs } from "../../src/js/mod-api.ts";
const mode = process.argv[2];
const base = "http://127.0.0.1:18181";
const slots = new Map<string, any>(), edges = new Set<string>(), hw: any[] = [];
const ws = new WebSocket("ws://127.0.0.1:18181/websocket");
ws.onmessage = (e) => {
  const ev: any = parseWs(String(e.data)); if (!ev) return;
  if (ev.type === "add") slots.set(ev.label, { label: ev.label, uri: ev.uri, x: ev.x, y: ev.y });
  else if (ev.type === "connect") edges.add(ev.src + " " + ev.dst);
  else if (ev.type === "disconnect") edges.delete(ev.src + " " + ev.dst);
  else if (ev.type === "hwPort") hw.push(ev);
};
await new Promise((r) => setTimeout(r, 3000));
const rs: any[] = [];
for (const s of slots.values()) {
  const m: any = await (await fetch(base + "/effect/get?uri=" + encodeURIComponent(s.uri))).json();
  const p = (k: string, d: string) => ((m.ports[k] || {})[d] || []).map((q: any) => q.symbol);
  rs.push({ ...s, size: [500, 200], ports: { audio: { in: p("audio", "input"), out: p("audio", "output") }, midi: { in: p("midi", "input"), out: p("midi", "output") }, cv: { in: p("cv", "input"), out: p("cv", "output") } } });
}
const ordered = sortSlots(rs);
const audio = (name: string) => hw.filter((h) => h.kind === "audio" && h.path.startsWith(name)).map((h) => h.path).sort();
const spec = (name: string) => ({ audio: audio(name), midi: [], cv: [], join: false });
const want = chainConnections(ordered, spec("capture"), spec("playback"), mode as any);
const wantSet = new Set((want || []).map((p) => p[0] + " " + p[1]));
const relevant = (k: string) => !k.startsWith("midi_");
const live = new Set([...edges].filter(relevant));
const missing = [...wantSet].filter((k) => !live.has(k)), extra = [...live].filter((k) => !wantSet.has(k));
console.log(`mode=${mode} order=${ordered.map((s) => s.label).join(">")} live=${live.size} want=${wantSet.size} missing=${JSON.stringify(missing)} extra=${JSON.stringify(extra)}`);
if (mode !== "patchbay" && (missing.length || extra.length)) console.log("LIVE:", [...live].sort().join(" | "));
process.exit(0);
