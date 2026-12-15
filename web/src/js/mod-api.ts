// The MOD protocol subset the client uses (mirrors src/mod_rack/mod_client.py): REST calls, WS text commands and
// the parser for WS events. No DOM; the state it needs (base URL, socket, demo slots, logging) is passed to createApi().

export const GRAPH_PREFIX = "/graph/";
export function stripPrefix(s) { return s.startsWith(GRAPH_PREFIX) ? s.slice(GRAPH_PREFIX.length) : s; }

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

// ---------- WS events ----------
export function parseWs(message) {
  const parts = message.split(/\s+/);
  switch (parts[0]) {
    case "add":            // add /graph/label uri x y ...
      if (parts.length >= 3) return { type: "add", label: stripPrefix(parts[1]), uri: parts[2],
                                      x: parseFloat(parts[3]) || 0, y: parseFloat(parts[4]) || 0,
                                      bypassed: Number(parts[5]) > 0 };   // initial bypass state is the 5th field after the uri
      return null;
    case "remove":         // remove /graph/label | remove :all
      if (parts[1] === ":all") return { type: "removeAll" };
      return parts[1] ? { type: "remove", label: stripPrefix(parts[1]) } : null;
    case "plugin_pos":     // plugin_pos /graph/label x y
      return { type: "pos", label: stripPrefix(parts[1]), x: parseFloat(parts[2]), y: parseFloat(parts[3]) };
    case "param_set":      // param_set /graph/label symbol value
      return { type: "param", label: stripPrefix(parts[1]), symbol: parts[2], value: parseFloat(parts[3]) };
    case "patch_set": {    // patch_set /graph/label <writable 0|1> <uri> <type char> <value (may contain spaces)>
      const m = /^patch_set (\S+) (\d) (\S+) (\S) ([\s\S]*)$/.exec(message);
      return m ? { type: "patch", label: stripPrefix(m[1]), uri: m[3], vtype: m[4], value: m[5] } : null;
    }
    case "output_set":     // output_set /graph/label symbol value   (monitored output ports)
      return { type: "output", label: stripPrefix(parts[1]), symbol: parts[2], value: parseFloat(parts[3]) };
    case "stats":          // stats <cpu %> <xruns>
      return { type: "stats", cpu: parseFloat(parts[1]), xruns: parseInt(parts[2], 10) };
    case "sys_stats":      // sys_stats <ram %> <cpu kHz|0> <temp m°C|0>   (devices only)
      return { type: "sysStats", mem: parseFloat(parts[1]), freq: parseInt(parts[2], 10) || 0, temp: parseInt(parts[3], 10) || 0 };
    case "transport":      // transport <rolling 0|1> <beats per bar> <bpm> <sync mode>
      return { type: "transport", rolling: Number(parts[1]) !== 0, bpb: parseFloat(parts[2]), bpm: parseFloat(parts[3]) };
    case "preset":         // preset /graph/label <uri | null>: the plugin's current preset changed
      return parts[1] ? { type: "preset", label: stripPrefix(parts[1]), uri: parts[2] && parts[2] !== "null" ? parts[2] : "" } : null;
    case "loading_start": return { type: "loadingStart" };
    case "add_hw_port":    // add_hw_port /graph/capture_1 audio 0 Capture_1 1   (dir 0 = source/capture, 1 = sink/playback)
      return parts[1] ? { type: "hwPort", path: stripPrefix(parts[1]), kind: parts[2], dir: Number(parts[3]) } : null;
    case "remove_hw_port": return parts[1] ? { type: "hwPortRemove", path: stripPrefix(parts[1]) } : null;
    case "connect": case "disconnect":      // connect /graph/<a>/<port> /graph/<b>/<port>   (replayed for the whole graph on connect)
      return parts[2] ? { type: parts[0], src: stripPrefix(parts[1]), dst: stripPrefix(parts[2]) } : null;
    default: return null;  // stats, transport, add_hw_port, connect, ...
  }
}

