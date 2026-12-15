// The WebSocket link to MOD: host field, connect / disconnect button, auto-reconnect, the status line.
// Moved out of main.ts as it was.
// createConnection({ st, $, log, applyEvent }) -> { connect, setStatus }
import { parseWs } from "./mod-api.ts";
import type { State } from "../core/types.ts";
import type { Dom } from "./ui-types.ts";

const PORT = 18181;

export function createConnection({ st, $, log, applyEvent }: { st: State; $: Dom; log: (m: string) => void; applyEvent: (ev: NonNullable<ReturnType<typeof parseWs>>) => void }) {
  function setStatus(t) { $("status").textContent = t; }

  function connect() {
    // "host:port" as typed; a bare host means the MOD port. By default we use the
    // page's own origin (served through serve.py), which is same-origin with MOD.
    const typed = $<HTMLInputElement>("host").value.trim() || location.host || `127.0.0.1:${PORT}`;
    const hostPort = typed.includes(":") ? typed : `${typed}:${PORT}`;
    st.base = `http://${hostPort}`;
    st.wsUrl = `ws://${hostPort}/websocket`;
    if (st.ws) { st.ws.onclose = null; st.ws.close(); }
    clearTimeout(st.reconnectTimer);
    st.manualClose = false;
    setStatus(`connecting to ${st.wsUrl}…`);
    const ws = new WebSocket(st.wsUrl);
    st.ws = ws;
    ws.onopen = () => {
      st.slots.clear();                       // MOD replays the full state on connect
      setStatus(`connected: ${st.wsUrl}`); $("connect").textContent = "Disconnect"; log("open");
    };
    ws.onclose = () => {
      if (st.ws !== ws) return;
      setStatus("disconnected"); $("connect").textContent = "Connect"; log("close");
      if (!st.manualClose) {                  // auto-reconnect (proxy/MOD restart, idle drop)
        st.reconnectTimer = setTimeout(connect, 1000);
        setStatus("disconnected, reconnecting…");
      }
    };
    ws.onerror = () => setStatus("connection error");
    ws.onmessage = (e) => {
      const ev = parseWs(e.data);
      if (ev) applyEvent(ev);
    };
  }

  // the connect button and the default host; the first connect is started by the caller
  function start() {
    $("connect").addEventListener("click", () => {
      if (st.ws && st.ws.readyState === WebSocket.OPEN) { st.manualClose = true; st.ws.close(); } else connect();
    });
    $<HTMLInputElement>("host").value = location.host || `127.0.0.1:${PORT}`;
    connect();
  }
  return { connect, setStatus, start };
}
