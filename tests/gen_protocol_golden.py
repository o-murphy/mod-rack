"""Golden vectors for the MOD protocol layer, produced by the REAL Python client code (the reference implementation).

The web client re-implements the pure part in TypeScript (web/src/core/protocol.ts) and its test (web/tests/protocol.test.js)
must reproduce every vector. Python is the reference.

  * parse    : WsProtocol.parse(message) -> the event (as a neutral dict) or None
  * not_modelled : messages Python turns into an event / UnknownEvent that the TypeScript side deliberately does not model (-> null)
  * ws       : the text of the WS commands WsClient sends (effect_param_set, effect_bypass, plugin_pos)
  * rest     : the requests Client sends (path, query params or POST body) for the effect_* calls
  * response : Client._parse_response for text / JSON bodies (status >= 400 -> None, "true" / "false" -> bool, JSON, text, empty -> None)
  * ws_url   : WsClient.ws_url for a base URL (the default port is 18181, not 80)
  * file_url : Client.download_file's URL on the MODEP file server (:8081)

Not covered on purpose: `transport` (Python builds the event but forgets to return it), `patch_set` and `preset` (UnknownEvent in Python;
the UI needs them, see web/tests/mod-api.test.js), pydantic-free numeric oddities like float("1_0") or float("nan").

Usage:
    uv run python tests/gen_protocol_golden.py            # (re)write tests/golden/protocol.json
    uv run python tests/gen_protocol_golden.py --check    # exit 1 if the file is out of date
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from types import SimpleNamespace

import requests

from mod_rack import mod_client as mc
from mod_rack.schema.effect import PortDirection

GOLDEN = Path(__file__).resolve().parent / "golden" / "protocol.json"

MESSAGES = [
    "ping",
    "ping extra",
    "stats 12.5 3",
    "stats 1e1 0",
    "stats .5 2",
    "stats 5. 2",
    "stats -0 1",
    "stats 12.5 3 extra",
    "stats 12.5",
    "stats x 3",
    "stats 12.5 3.5",
    "  stats   1.5   2  ",
    "sys_stats 23.4 1500000 41000",
    "sys_stats 23.4 0 0",
    "sys_stats 23.4 0",
    "sys_stats 23.4 x 0",
    "sys_stats 23.4 1.5 0",
    "data_ready 1",
    "data_ready 0 more",
    "data_ready",
    "data_ready x",
    "loading_start",
    "loading_start 1 1",
    "loading_end",
    "loading_end 0 0",
    "resetConnections",
    "resetConnections now",
    "add_hw_port /graph/capture_1 audio 0 Capture_1 1",
    "add_hw_port /graph/playback_1 audio 1 Playback_1 1",
    "add_hw_port /graph/midi_merger_out midi 0 MIDI_Capture 2",
    "add_hw_port /graph/cv_1 cv 1 CV_1 3",
    "add_hw_port /graph/x audio 5 X 1",
    "add_hw_port /graph/x video 0 X 1",
    "add_hw_port /graph/x audio 0 X",
    "add_hw_port /graph/x audio 0 X one",
    "add_hw_port /graph/x audio zero X 1",
    "add_hw_port capture_1 audio 0 C 1 extra",
    "remove_hw_port /graph/capture_1",
    "remove_hw_port capture_1 more",
    "remove_hw_port",
    "plugin_pos /graph/gain1 150 100",
    "plugin_pos /graph/gain1 150.5 -20.25",
    "plugin_pos /graph/gain1 x 100",
    "plugin_pos /graph/gain1 150",
    "plugin_pos gain1 1e2 0.5 more",
    "add /graph/gain1 http://x/Gain 150 100",
    "add /graph/gain1 http://x/Gain",
    "add /graph/gain1 http://x/Gain 150.5 100.25 0",
    "add /graph/gain1 http://x/Gain x 100",
    "add /graph/gain1 http://x/Gain 150 y",
    "add gain1 http://x/Gain 1 2 3 4 5",
    "add /graph/gain1",
    "add",
    "add /graph/gain1 http://x/Gain 1e2 .5",
    "remove :all",
    "remove :all extra",
    "remove /graph/gain1",
    "remove gain1 extra",
    "remove",
    "connect /graph/capture_1 /graph/gain1/In",
    "disconnect /graph/gain1/Out /graph/playback_1",
    "connect /graph/a",
    "connect",
    "connect a/out b/in extra",
    "param_set /graph/gain1 Gain 0.5",
    "param_set /graph/gain1 Gain -3",
    "param_set /graph/gain1 Gain 1e-3",
    "param_set /graph/gain1 Gain x",
    "param_set /graph/gain1 Gain",
    "param_set /graph/gain1 :bypass 1",
    "param_set /graph/gain1 :bypass 0",
    "param_set /graph/gain1 :bypass 0.5",
    "param_set /graph/gain1 :bypass 0.6",
    "param_set /graph/gain1 :bypass 0.49",
    "param_set /graph/gain1 :bypass x",
    "param_set gain1 Gain 2 extra",
    "output_set /graph/tuner1 freq 440.5",
    "output_set /graph/tuner1 freq",
    "output_set /graph/tuner1 freq x",
    "output_set /graph/gain1 :bypass 1",
    "foo bar",
    "",
    "   ",
]
NOT_MODELLED = [
    "truebypass 1 2",
    "truebypass 1",
    "truebypass x 2",
    "size 1 2",
    "pb_size 1 2",
    "pb_size x 2",
    "pb_size 1",
]


def neutral(e: object) -> dict | None:
    """The Python event as a plain dict in the TypeScript vocabulary (shared fields only)."""
    match e:
        case None | mc.UnknownEvent():
            return None
        case mc.PingEvent():
            return {"type": "ping"}
        case mc.StatsEvent():
            return {"type": "stats", "cpu": e._a, "xruns": e._b}
        case mc.SysStatsEvent():
            return {"type": "sysStats", "mem": e._a, "freq": e._b, "temp": e._c}
        case mc.DataReadyEvent():
            return {"type": "dataReady", "value": e.value}
        case mc.LoadingStartEvent():
            return {"type": "loadingStart"}
        case mc.LoadingEndEvent():
            return {"type": "loadingEnd"}
        case mc.ResetConnectionsEvent():
            return {"type": "resetConnections"}
        case mc.GraphAddHwPortEvent():
            d = {PortDirection.INPUT: 0, PortDirection.OUTPUT: 1}.get(e.direction, "unknown")
            return {
                "type": "hwPort",
                "path": e.symbol,
                "kind": e.port_type.value,
                "dir": d,
                "name": e.name,
                "index": e.index,
            }
        case mc.GraphRemoveHwPortEvent():
            return {"type": "hwPortRemove", "path": e.symbol}
        case mc.GraphPluginPosEvent():
            return {"type": "pos", "label": e.label, "x": e.x, "y": e.y}
        case mc.GraphPluginAddEvent():
            return {"type": "add", "label": e.label, "uri": e.uri, "x": e.x, "y": e.y}
        case mc.RemoveAllEvent():
            return {"type": "removeAll"}
        case mc.GraphPluginRemoveEvent():
            return {"type": "remove", "label": e.label}
        case mc.GraphConnectEvent():
            return {"type": "connect", "src": e.src_path, "dst": e.dst_path}
        case mc.GraphDisconnectEvent():
            return {"type": "disconnect", "src": e.src_path, "dst": e.dst_path}
        case mc.GraphParamSetBypassEvent():
            return {"type": "param", "symbol": ":bypass", "label": e.label, "bypassed": e.bypassed}
        case mc.GraphParamSetEvent():
            return {"type": "param", "label": e.label, "symbol": e.symbol, "value": e.value}
        case mc.GraphOutputSetEvent():
            return {"type": "output", "label": e.label, "symbol": e.symbol, "value": e.value}
    return {"type": "other:" + type(e).__name__}


def parse_cases() -> list[dict]:
    return [{"message": m, "event": neutral(mc.WsProtocol.parse(m))} for m in MESSAGES]


def ws_cases() -> list[dict]:
    sent: list[str] = []
    ws = mc.WsClient.__new__(mc.WsClient)
    ws.conn = SimpleNamespace(connected=True, send=lambda c: sent.append(c) or True)  # type: ignore[assignment]
    calls = [
        ("param_set", ("gain1", "Gain", 0.5)),
        ("param_set", ("gain1", "Gain", -3)),
        ("param_set", ("gain1", "Gain", 0.25)),
        ("param_set", ("f_1", "Tone Knob", 7)),
        ("bypass", ("gain1", True)),
        ("bypass", ("gain1", False)),
        ("plugin_pos", ("gain1", 150, 100)),
        ("plugin_pos", ("gain1", 150.5, -20.25)),
        ("plugin_pos", ("c1", 1150, 300)),
    ]
    out = []
    for name, args in calls:
        sent.clear()
        {"param_set": ws.effect_param_set, "bypass": ws.effect_bypass, "plugin_pos": ws.plugin_pos}[name](*args)
        out.append({"call": name, "args": list(args), "command": sent[0]})
    return out


def rest_cases() -> list[dict]:
    rec: list[tuple] = []
    c = mc.Client.__new__(mc.Client)
    c.version = "V1"
    c.ws = None  # type: ignore[assignment]  # effect_position falls back to REST
    c._get = lambda path, **kw: rec.append(("GET", path, kw)) or True  # type: ignore[method-assign]
    c._post = lambda path, payload: rec.append(("POST", path, payload)) or True  # type: ignore[method-assign]
    calls = [
        ("effect_list", ()),
        ("effect_get", ("http://x/Gain",)),
        ("effect_get", ("http://x/y#z",)),
        ("effect_image", ("http://x/Gain",)),
        ("effect_image", ("http://x/Gain", "thumbnail.png")),
        ("effect_add", ("gain1", "http://x/Gain")),
        ("effect_add", ("gain1", "http://x/Gain", 150, 100)),
        ("effect_add", ("gain1", "http://x/Gain", 150.5, 100.25)),
        ("effect_remove", ("gain1",)),
        ("effect_connect", ("capture_1", "gain1/In")),
        ("effect_disconnect", ("gain1/Out", "playback_1")),
        ("effect_param_set", ("gain1", "Gain", 0.5)),
        ("effect_param_set", ("gain1", "Gain", 3)),
        ("effect_bypass", ("gain1", True)),
        ("effect_bypass", ("gain1", False)),
        ("effect_preset_load", ("gain1", "http://x/p#1")),
        ("effect_position", ("gain1", 150, 100)),
        ("effect_position", ("gain1", 150.5, 100.25)),
        ("ping", ()),
        ("reset", ()),
    ]
    out = []
    for name, args in calls:
        rec.clear()
        getattr(c, name)(*args)
        method, path, extra = rec[0]
        item: dict = {"call": name, "args": list(args), "method": method, "path": path}
        if method == "GET":
            item["params"] = extra
        else:
            item["body"] = extra
        out.append(item)
    return out


URL_BASE = "http://mod:18181"
URL_CASES: list[tuple[str, dict]] = [
    ("/effect/list", {}),
    ("/effect/get", {"uri": "http://x/Gain", "version": "V1"}),
    ("/effect/get", {"uri": "http://x/y#z", "version": "0.0.0"}),
    ("/effect/get", {"uri": "urn:a b/c~d*e'f(g)h!i+j&k=l?m%n\u00e9\u0416 ", "version": "v=1"}),
    ("/effect/add//graph/gain1", {"uri": "http://x/Gain", "x": 150, "y": 100}),
    ("/effect/add//graph/gain1", {"uri": "http://x/Gain", "x": 150.5, "y": 100.25}),
    ("/effect/preset/load//graph/gain1", {"uri": "http://x/p#1"}),
    ("/effect/connect//graph/capture_1,/graph/gain1/In", {}),
    ("/effect/image/screenshot.png", {"uri": "http://guitarix.sourceforge.net/plugins/gx_amp#GUITARIX"}),
]  # fmt: skip


def url_cases() -> list[dict]:
    import requests

    return [
        {"base": URL_BASE, "path": p, "params": q, "url": requests.Request("GET", URL_BASE + p, params=q).prepare().url}
        for p, q in URL_CASES
    ]


RESPONSES = [
    (200, "true"),
    (200, "True"),
    (200, " false\n"),
    (200, "FALSE"),
    (200, '{"valid": true, "uri": "x"}'),
    (200, "[1, 2, 3]"),
    (200, "null"),
    (200, "7"),
    (200, '"str"'),
    (200, "plain text"),
    (200, "  spaced  "),
    (200, ""),
    (200, "   "),
    (200, "{broken"),
    (404, "not found"),
    (500, "true"),
    (400, ""),
    (204, ""),
    (302, ""),
    (200, "[]"),
    (200, "0"),
    (200, "yes"),
]
BASES = [
    "http://127.0.0.1:18181",
    "http://127.0.0.1:18181/",
    "http://host",
    "https://host",
    "http://host:8080/",
    "http://host:8080/path?x=1",
    "https://host:8443",
    "http://HOST:80",
    "http://user:pw@host:9000",
    "ws://host:1",
    "127.0.0.1:18181",
    "modep.local",
    "http://192.168.88.247:80/",
]
FILES = [
    ("http://127.0.0.1:18181", "rack/config.toml"),
    ("http://modep.local", "rack/config.toml"),
    ("http://192.168.1.5:80/", "a b/c.toml"),
    ("https://host:443", "x"),
]


def response_cases() -> list[dict]:
    c = mc.Client.__new__(mc.Client)
    out = []
    for status, text in RESPONSES:
        r = requests.Response()
        r.status_code = status
        r._content = text.encode()
        r.encoding = "utf-8"
        r.headers["Content-Type"] = "application/json"
        out.append({"status": status, "text": text, "result": c._parse_response(r)})
    return out


def ws_url_cases() -> list[dict]:
    return [{"base": b, "ws_url": mc.WsClient(b).ws_url} for b in BASES]


def file_url_cases() -> list[dict]:
    out = []
    for base, path in FILES:
        got: list[str] = []
        real_get = requests.get
        requests.get = lambda url, **kw: got.append(url) or SimpleNamespace(content=b"")  # type: ignore[assignment]
        try:
            mc.Client.__new__(mc.Client).__class__.download_file(SimpleNamespace(base_url=base), path)  # type: ignore[arg-type]
        finally:
            requests.get = real_get
        out.append({"base": base, "path": path, "url": got[0]})
    return out


def not_modelled_cases() -> list[dict]:
    return [{"message": m, "python": type(mc.WsProtocol.parse(m)).__name__} for m in NOT_MODELLED]


def build() -> dict:
    return {
        "version": 1,
        "parse": parse_cases(),
        "not_modelled": not_modelled_cases(),
        "ws": ws_cases(),
        "rest": rest_cases(),
        "response": response_cases(),
        "ws_url": ws_url_cases(),
        "urls": url_cases(),
        "file_url": file_url_cases(),
    }


def render(data: dict) -> str:
    """One case per line: small file, line-based diffs."""
    parts = []
    for key in ("parse", "not_modelled", "ws", "rest", "response", "ws_url", "file_url", "urls"):
        lines = ",\n".join(json.dumps(c, ensure_ascii=False, separators=(",", ":")) for c in data[key])
        parts.append(f'"{key}":[\n{lines}\n]')
    return '{"version":' + str(data["version"]) + "," + ",".join(parts) + "}\n"


def main() -> int:
    text = render(build())
    if "--check" in sys.argv:
        if not GOLDEN.exists() or GOLDEN.read_text() != text:
            print(f"{GOLDEN} is out of date: run `uv run python tests/gen_protocol_golden.py`")
            return 1
        print("golden is up to date")
        return 0
    GOLDEN.write_text(text)
    print(f"wrote {GOLDEN} ({len(MESSAGES)} messages)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
