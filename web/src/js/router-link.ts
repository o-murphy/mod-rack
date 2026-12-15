// The link to the router (src/mod_rack service, WS :9000): for now only the plugin whitelist (config_get -> st.allowed, which greys out
// the plugins the router would drop). Reconnects by itself. Moved out of main.ts as it was.
// startRouterLink({ st, refreshPicker })

export function startRouterLink({ st, refreshPicker }) {
    const q = new URLSearchParams(location.search).get("router");
    const url = `ws://${q || `${location.hostname || "127.0.0.1"}:9000`}`;
    let ws;
    const open = () => {
      try { ws = new WebSocket(url); } catch (e) { return setTimeout(open, 5000); }
      ws.onopen = () => ws.send(JSON.stringify({ cmd: "config_get" }));
      ws.onmessage = (ev) => {
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.event !== "config" || !Array.isArray(m.plugins)) return;
        st.allowed = new Set(m.plugins.map((x) => x.uri));
        refreshPicker();                       // the whitelist changed: redraw the list if it is open
      };
      ws.onclose = () => { st.allowed = null; setTimeout(open, 5000); };
      ws.onerror = () => { try { ws.close(); } catch (e) {} };
    };
    open();
}
