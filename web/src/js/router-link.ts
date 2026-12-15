// The link to the router (src/mod_rack service, WS :9000), through the ConfigSource of core/config-source.ts: for now only the plugin whitelist
// (-> st.allowed, which greys out the plugins the router would drop). `?router=host:port` overrides the address.
// startRouterLink({ st, refreshPicker }) -> the ConfigSource
import { createRouterConfigSource } from "../core/config-source.ts";

export function startRouterLink({ st, refreshPicker }) {
  const q = new URLSearchParams(location.search).get("router");
  const source = createRouterConfigSource({ url: `ws://${q || `${location.hostname || "127.0.0.1"}:9000`}` });
  source.subscribe(({ config }) => {
    const allowed = config ? new Set<string>(config.plugins.map((p) => p.uri)) : null;   // null = no router: nothing is greyed out
    if (!allowed && !st.allowed) return;                                       // still no router: nothing changed
    st.allowed = allowed;
    refreshPicker();                                                           // the whitelist changed: redraw the list if it is open
  });
  return source;
}
