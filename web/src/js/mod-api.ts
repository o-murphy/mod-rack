// The MOD protocol subset the browser UI uses (mirrors src/mod_rack/mod_client.py): REST calls and WS text commands bound to the UI state;
// the event parser is core/protocol.ts. No DOM; the state it needs (base URL, socket, demo slots, logging) is passed to createApi().

/**
 * ctx: { st: { base, ws }, log(msg), isDemo(label) }   (st.base / st.ws are read on every call: they change on reconnect)
 */
export function createApi({ st, log, isDemo }) {
  // ---------- REST ----------
  async function apiGet(path, params = {}) {
    const q = new URLSearchParams(params).toString();
    const r = await fetch(`${st.base}${path}${q ? "?" + q : ""}`);
    if (!r.ok) throw new Error(`${path} -> ${r.status}`);
    return r.json();
  }
  function effectList() { return apiGet("/effect/list"); }                      // mod_client.effect_list
  function effectGet(uri) { return apiGet("/effect/get", { uri }); }
  function effectImageUrl(uri) { return `${st.base}/effect/image/thumbnail.png?uri=${encodeURIComponent(uri)}`; }
  function effectAdd(label, uri, x, y) { return apiGet(`/effect/add//graph/${label}`, { uri, x, y }); }
  const presetCall = (what, label, params) => apiGet(`/effect/preset/${what}//graph/${label}`, params);
  function effectRemove(label) { return apiGet(`/effect/remove//graph/${label}`); }

  // ---------- WS commands ----------
  function wsSend(text) {
    if (!st.ws || st.ws.readyState !== WebSocket.OPEN) { log("not connected, command skipped"); return false; }
    st.ws.send(text);
    return true;
  }
  function effectParamSet(label, symbol, value) { return isDemo(label) ? false : wsSend(`param_set /graph/${label}/${symbol} ${value}`); }
  function effectBypass(label, bypass) { return effectParamSet(label, ":bypass", bypass ? 1 : 0); }
  function effectPatchSet(label, uri, path) { return isDemo(label) ? false : wsSend(`patch_set /graph/${label} ${uri} p ${path}`); }   // 'p' = atom:Path
  function effectPosition(label, x, y) { return wsSend(`plugin_pos /graph/${label} ${Number(x)} ${Number(y)}`); }


  return { apiGet, effectList, effectGet, effectImageUrl, effectAdd, presetCall, effectRemove,
           wsSend, effectParamSet, effectBypass, effectPatchSet, effectPosition };
}

// ---------- WS events: the parser is pure and lives in core/protocol.ts ----------
export { parseWs, stripPrefix, GRAPH_PREFIX } from "../core/protocol.ts";
