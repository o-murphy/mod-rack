"""Golden replay vectors for the router engine (Orchestrator / Rack), produced by the REAL Python code.

Each scenario is a stream of MOD WebSocket messages and Rack calls with timestamps (virtual time), fed to a real
`Rack` whose MOD client is replaced by a small mock MOD (it answers REST calls and echoes the resulting events, like the
live MOD does: WS commands such as `plugin_pos` are NOT echoed to the sender) and whose `threading.Timer` is a manual
one. The generator records the stream it fed (`ops`, the echoes included) and what the engine did (`commands`, with the
time of each, the final state, every order-changed emission).

The TypeScript engine (web/src/core/engine.ts) replays the same `ops` against a fake client and a fake clock; its test
(web/tests/engine.test.js) must reproduce `commands`, `state` and `emits` exactly. Python is the reference.

Usage:
    uv run python tests/gen_engine_golden.py            # (re)write tests/golden/engine.json
    uv run python tests/gen_engine_golden.py --check    # exit 1 if the file is out of date
"""

from __future__ import annotations

import heapq
import itertools
import json
import secrets
import sys
import threading
from pathlib import Path
from typing import Any

import mod_rack.rack as rack_mod
from mod_rack.mod_client import WsProtocol
from mod_rack.rack import OrchestratorMode, Rack
from mod_rack.schema.config import Config

ROOT = Path(__file__).resolve().parent.parent
GOLDEN = ROOT / "tests" / "golden" / "engine.json"

ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"


# ---------------------------------------------------------------------------------------------------------------------
# fixtures: the plugins MOD "has installed"
# ---------------------------------------------------------------------------------------------------------------------


def _ports(ins: list[str], outs: list[str]) -> dict:
    return {
        "input": [{"index": i, "name": s, "symbol": s} for i, s in enumerate(ins)],
        "output": [{"index": i, "name": s, "symbol": s} for i, s in enumerate(outs)],
    }


# uri -> (effect data, screenshot size)
EFFECTS: dict[str, tuple[dict, tuple[int, int]]] = {
    "urn:mono": (
        {"uri": "urn:mono", "name": "Mono", "ports": {"audio": _ports(["in"], ["out"])}},
        (300, 150),
    ),
    "urn:stereo": (
        {"uri": "urn:stereo", "name": "Stereo", "ports": {"audio": _ports(["in_l", "in_r"], ["out_l", "out_r"])}},
        (400, 200),
    ),
    "urn:synth": (  # MIDI in, stereo audio out
        {
            "uri": "urn:synth",
            "name": "Synth",
            "ports": {"audio": _ports([], ["out_l", "out_r"]), "midi": _ports(["midi_in"], [])},
        },
        (500, 250),
    ),
    "urn:fx/with-dash#frag": (  # label from uri; ports given out of index order
        {
            "uri": "urn:fx/with-dash#frag",
            "name": "Dash",
            "ports": {
                "audio": {
                    "input": [{"index": 1, "name": "b", "symbol": "b"}, {"index": 0, "name": "a", "symbol": "a"}],
                    "output": [{"index": 0, "name": "o", "symbol": "o"}],
                },
                "midi": _ports(["m_in"], ["m_out"]),
                "cv": _ports(["cv_in"], ["cv_out"]),
            },
        },
        (0, 0),
    ),
    "urn:unlisted": (  # installed but not in the whitelist
        {"uri": "urn:unlisted", "name": "Unlisted", "ports": {"audio": _ports(["in"], ["out"])}},
        (100, 100),
    ),
}

BASE_PLUGINS = [
    {"name": "Mono", "uri": "urn:mono"},
    {"name": "Stereo", "uri": "urn:stereo"},
    {"name": "Synth", "uri": "urn:synth"},
    {"name": "Dash", "uri": "urn:fx/with-dash#frag"},
]


def config(mode: str = "hard_bypass", *, hw: dict | None = None, plugins: list[dict] | None = None) -> dict:
    return {
        "hardware": hw or {},
        "rack": {"routing_mode": mode},
        "plugins": plugins if plugins is not None else BASE_PLUGINS,
    }


# ---------------------------------------------------------------------------------------------------------------------
# the mock MOD and the driver
# ---------------------------------------------------------------------------------------------------------------------


class FakeTimer:
    """threading.Timer driven by hand (`Driver.advance`)."""

    clock: Driver

    def __init__(self, interval, function, args=None, kwargs=None):
        self.interval = interval
        self.function = function
        self.args = args or ()
        self.kwargs = kwargs or {}
        self.cancelled = False

    def start(self):
        FakeTimer.clock.add_timer(self)

    def cancel(self):
        self.cancelled = True


class MockWs:
    def __init__(self, drv: Driver):
        self.drv = drv

    def on(self, event_type, cb):
        self.drv.handlers.setdefault(event_type, []).append(cb)

    def connect(self):
        pass


class MockClient:
    """The MOD REST API as the router sees it, plus the events MOD would send back."""

    def __init__(self, drv: Driver, *, fail_remove: bool = False):
        self.drv = drv
        self.ws = MockWs(drv)
        self.edges: set[tuple[str, str]] = set()
        self.plugins: dict[str, str] = {}
        self.fail_remove = fail_remove

    def observe(self, text: str):
        """MOD's own graph follows every message it sends (also those it did not send because of a REST call of ours)."""
        parts = text.split()
        pre = "/graph/"
        match parts:
            case ["add", inst, uri, *_]:
                self.plugins[inst.removeprefix(pre)] = uri
            case ["remove", ":all"] | ["loading_start"]:
                self.plugins.clear()
                self.edges.clear()
            case ["remove", inst, *_]:
                self.plugins.pop(inst.removeprefix(pre), None)
            case ["connect", a, b, *_]:
                self.edges.add((a.removeprefix(pre), b.removeprefix(pre)))
            case ["disconnect", a, b, *_]:
                self.edges.discard((a.removeprefix(pre), b.removeprefix(pre)))

    def effect_list(self):
        return [{"uri": u} for u in EFFECTS]

    def effect_get(self, uri):
        return json.loads(json.dumps(EFFECTS[uri][0]))

    def effect_image_size(self, uri, filename="screenshot.png"):
        return EFFECTS[uri][1]

    def effect_add(self, label, uri, x=200, y=400):
        self.drv.cmd("add", label, uri, x, y)
        self.plugins[label] = uri
        self.drv.echo(f"add /graph/{label} {uri} {int(x)}.0 {int(y)}.0 0.0")
        return {"valid": True}

    def effect_remove(self, label):
        self.drv.cmd("remove", label)
        if self.fail_remove or label not in self.plugins:
            return False
        for a, b in sorted(self.edges):
            if a.split("/")[0] == label or b.split("/")[0] == label:
                self.edges.discard((a, b))
                self.drv.echo(f"disconnect /graph/{a} /graph/{b}")
        del self.plugins[label]
        self.drv.echo(f"remove /graph/{label}")
        return True

    def effect_connect(self, out, inp):
        self.drv.cmd("connect", out, inp)
        self.edges.add((out, inp))
        self.drv.echo(f"connect /graph/{out} /graph/{inp}")
        return True

    def effect_disconnect(self, out, inp):
        self.drv.cmd("disconnect", out, inp)
        self.edges.discard((out, inp))
        self.drv.echo(f"disconnect /graph/{out} /graph/{inp}")
        return True

    def effect_position(self, label, x, y):
        self.drv.cmd("pos", label, x, y)  # WS plugin_pos: MOD does not echo it to the sender
        return True

    def reset(self):
        self.drv.cmd("reset")
        self.edges.clear()
        self.plugins.clear()
        self.drv.echo("remove :all")
        return True


class Driver:
    def __init__(self):
        self.now = 0.0
        self.seq = itertools.count()
        self.timers: list[tuple[float, int, FakeTimer]] = []
        self.handlers: dict[type, list] = {}
        self.inbox: list[str] = []
        self.ops: list[dict] = []
        self.commands: list[list] = []
        self.emits: list[dict] = []
        self.rack: Rack
        self.client: MockClient

    # -- time --
    def add_timer(self, t: FakeTimer):
        heapq.heappush(self.timers, (round(self.now + t.interval, 6), next(self.seq), t))

    def advance(self, dt: float):
        self.advance_to(round(self.now + dt, 6))

    def advance_to(self, target: float):
        while self.timers and self.timers[0][0] <= target:
            when, _, t = heapq.heappop(self.timers)
            if t.cancelled:
                continue
            self.now = when
            t.function(*t.args, **t.kwargs)
            self.drain()
        self.now = target

    # -- records --
    def cmd(self, name: str, *args):
        self.commands.append([self.now, name, *args])

    def echo(self, text: str):
        self.inbox.append(text)

    def drain(self):
        while self.inbox:
            self.dispatch(self.inbox.pop(0))

    # -- input --
    def dispatch(self, text: str):
        self.ops.append({"t": self.now, "ws": text})
        self.client.observe(text)
        ev = WsProtocol.parse(text)
        if ev is not None:
            for cb in list(self.handlers.get(type(ev), [])):
                try:
                    cb(ev)
                except Exception:  # the WS thread logs a failing handler and goes on
                    pass
        self.drain()

    def ws(self, text: str, dt: float = 0.0):
        self.advance(dt)
        self.dispatch(text)

    def call(self, method: str, *args):
        self.ops.append({"t": self.now, "call": [method, *args]})
        getattr(self.rack, method)(*args)
        self.drain()

    def emit_hook(self, slots):
        self.emits.append({"t": self.now, "order": [s.label for s in slots]})


class InsertionOrderedSet:
    """The router's `_connections` is a plain set, whose iteration order (hash-randomized) shows in `clear()`. For reproducible vectors
    the generator swaps in this insertion-ordered one; the TypeScript Set iterates the same way."""

    def __init__(self):
        self._d: dict = {}

    def add(self, x):
        self._d[x] = None

    def discard(self, x):
        self._d.pop(x, None)

    def clear(self):
        self._d.clear()

    def __contains__(self, x):
        return x in self._d

    def __iter__(self):
        return iter(self._d)

    def __len__(self):
        return len(self._d)

    def __sub__(self, other):
        return set(self._d) - set(other)

    def __rsub__(self, other):
        return set(other) - set(self._d)


def run(name: str, cfg: dict, script, *, mode: str = "manager", fail_remove: bool = False) -> dict:
    drv = Driver()
    FakeTimer.clock = drv
    counter = itertools.count()
    saved = (rack_mod.Client, threading.Timer, secrets.choice)
    drv.client = MockClient(drv, fail_remove=fail_remove)
    rack_mod.Client = lambda _url=None: drv.client  # type: ignore[assignment]
    threading.Timer = FakeTimer  # type: ignore[misc,assignment]
    secrets.choice = lambda seq: seq[next(counter) % len(seq)]  # type: ignore[assignment]
    try:
        drv.rack = Rack(
            config=Config.model_validate(cfg),
            mode=OrchestratorMode.MANAGER if mode == "manager" else OrchestratorMode.OBSERVER,
        )
        drv.rack._connections = InsertionOrderedSet()  # type: ignore[assignment]
        drv.rack.on_rack_order_changed(drv.emit_hook)
        script(drv)
        drv.advance(1.0)  # let every pending timer run
        r = drv.rack

        def ports(h):
            return {"audio": list(h.audio_ports), "midi": list(h.midi_ports), "cv": list(h.cv_ports)}

        state = {
            "slots": [{"label": s.label, "x": s.pos_x, "y": s.pos_y} for s in r.slots],
            "connections": sorted(f"{a} {b}" for a, b in r._connections),
            "hw_in": ports(r.input_slot),
            "hw_out": ports(r.output_slot),
            "loading": r._loading,
            "normalizing": r.normalizing,
        }
    finally:
        rack_mod.Client, threading.Timer, secrets.choice = saved  # type: ignore[misc,assignment]
    return {
        "name": name,
        "config": cfg,
        "mode": mode,
        "fail_remove": fail_remove,
        "ops": drv.ops,
        "end": drv.now,
        "commands": drv.commands,
        "emits": drv.emits,
        "state": state,
    }


# ---------------------------------------------------------------------------------------------------------------------
# scenarios
# ---------------------------------------------------------------------------------------------------------------------

HW = [
    "add_hw_port /graph/capture_1 audio 0 Capture_1 1",
    "add_hw_port /graph/capture_2 audio 0 Capture_2 2",
    "add_hw_port /graph/playback_1 audio 1 Playback_1 1",
    "add_hw_port /graph/playback_2 audio 1 Playback_2 2",
]
HW_MIDI = [
    "add_hw_port /graph/midi_capture_1 midi 0 MIDI_Capture_1 1",
    "add_hw_port /graph/midi_playback_1 midi 1 MIDI_Playback_1 1",
]


def boot(d: Driver, plugins: list[tuple[str, str, int, int]], *, hw=HW, extra=()):
    """What MOD sends when the client connects: the hardware ports, the plugins, then loading_end."""
    d.ws("loading_start")
    for m in hw:
        d.ws(m)
    for label, uri, x, y in plugins:
        d.ws(f"add /graph/{label} {uri} {x}.0 {y}.0 0.0")
    for m in extra:
        d.ws(m)
    d.ws("loading_end")
    d.advance(0.5)


CHAIN3 = [("b_mono", "urn:mono", 700, 100), ("a_stereo", "urn:stereo", 150, 100), ("c_synth", "urn:synth", 1200, 100)]


def s_boot(d):
    boot(d, CHAIN3, hw=HW + HW_MIDI)


def s_user_edits(d):
    boot(d, CHAIN3)
    d.ws("add /graph/z_dash urn:fx/with-dash#frag 2000.0 100.0 0.0", 0.3)
    d.advance(0.5)
    d.ws("plugin_pos /graph/b_mono 100.0 100.0", 0.2)  # the user dragged a slot to the front
    d.advance(0.5)
    d.ws("remove /graph/a_stereo", 0.2)
    d.advance(0.5)
    d.ws("disconnect /graph/hw_in/capture_1 /graph/c_synth/out_l", 0.0)  # some stray cable is removed
    d.advance(0.5)


def s_drag_reorder(d):
    boot(d, CHAIN3)
    d.ws("plugin_pos /graph/c_synth 10.0 100.0", 0.1)
    d.ws("plugin_pos /graph/c_synth 20.0 100.0", 0.02)  # a drag: many positions in a row
    d.ws("plugin_pos /graph/c_synth 30.0 100.0", 0.02)
    d.advance(0.5)
    d.ws("plugin_pos /graph/unknown 5.0 5.0", 0.1)  # a label we do not have
    d.ws("plugin_pos /graph/a_stereo 150.4 100.3", 0.2)  # less than one pixel: not a change
    d.advance(0.5)


def s_user_cuts_cable(d):
    boot(d, CHAIN3[:2])
    d.ws("disconnect /graph/a_stereo/out_l /graph/b_mono/in", 0.1)  # the router puts it back
    d.advance(0.5)
    d.ws("connect /graph/capture_2 /graph/b_mono/in", 0.1)  # an extra cable: removed
    d.advance(0.5)
    d.ws("resetConnections", 0.1)  # the cache is dropped, MOD tells nothing, so the router connects all again
    d.advance(0.5)


def s_unsupported(d):
    boot(d, CHAIN3[:1])
    d.ws("add /graph/intruder urn:unlisted 400.0 100.0 0.0", 0.2)  # not in the whitelist: removed after the debounce
    d.advance(0.5)
    d.ws(
        "add /graph/ghost urn:not-installed 900.0 100.0 0.0", 0.2
    )  # /effect/get fails: no slot, no removal (as in Python)
    d.advance(0.5)


def s_requests(d):
    boot(d, CHAIN3)
    d.call("request_add_plugin_at", "urn:mono", 1)  # between the first and the second slot
    d.advance(0.5)
    d.call("request_add_plugin_at", "urn:stereo", 99)  # at the end
    d.advance(0.5)
    d.call("request_add_plugin", "urn:unlisted")  # not supported: nothing is sent
    d.call("request_add_plugin", "urn:fx/with-dash#frag", 300, 500)
    d.advance(0.5)
    d.call("request_move_slot", 0, 2)
    d.advance(0.5)
    d.call("request_move_slot", 1, 1)  # nothing to do
    d.call("request_move_slot", -1, 2)
    d.call("request_move_slot", 0, 9)
    d.call("request_remove_plugin", d.rack.slots[1].label)  # neighbours are pre-connected, then the plugin goes
    d.advance(0.5)
    d.call("request_remove_plugin", "nope")
    d.advance(0.5)


def s_clear(d):
    boot(d, CHAIN3)
    d.call("clear")
    d.advance(0.5)
    d.call("clear")  # empty: nothing happens


def s_reload(d):
    boot(d, CHAIN3)
    d.ws("loading_start", 0.2)  # MOD loads a pedalboard: everything is dropped, then replayed
    d.ws("remove :all")
    d.ws("add /graph/other urn:stereo 300.0 100.0 0.0")
    d.ws("loading_end")
    d.advance(0.5)
    d.ws("remove :all", 0.1)
    d.advance(0.5)


def s_hw_ports(d):
    d.ws("loading_start")
    d.ws("add_hw_port /graph/capture_2 audio 0 Capture_2 2")  # index 2 arrives first: appended
    d.ws("add_hw_port /graph/capture_1 audio 0 Capture_1 1")  # then inserted at 1
    d.ws("add_hw_port /graph/capture_1 audio 0 Capture_1 1")  # a duplicate is ignored
    d.ws("add_hw_port /graph/playback_1 audio 1 Playback_1 1")
    d.ws("add_hw_port /graph/playback_2 audio 1 Playback_2 2")
    d.ws("add_hw_port /graph/cv_out cv 1 CV_Out 3")
    d.ws("add_hw_port /graph/odd audio 2 Odd 1")  # an unknown direction: ignored
    d.ws("loading_end")
    d.advance(0.5)
    d.ws("remove_hw_port /graph/capture_2", 0.1)
    d.advance(0.5)
    d.ws("remove_hw_port /graph/cv_out", 0.1)
    d.ws("remove_hw_port /graph/missing", 0.1)
    d.advance(0.5)
    d.ws("add /graph/m urn:mono 150.0 100.0 0.0")
    d.advance(0.5)


def s_big_rows(d):
    boot(
        d,
        [
            ("r1a", "urn:stereo", 150, 100),
            ("r1b", "urn:mono", 700, 130),
            ("r2a", "urn:synth", 300, 400),
            ("r2b", "urn:fx/with-dash#frag", 100, 420),
            ("r3", "urn:mono", 150, 900),
        ],
        hw=HW + HW_MIDI,
    )
    d.call("request_move_slot", 4, 0)
    d.advance(0.5)
    d.call("request_move_slot", 1, 3)
    d.advance(0.5)


def s_remove_fails(d):
    boot(d, CHAIN3)
    d.call("request_remove_plugin", "a_stereo")  # MOD refuses: the pre-connected cables stay until the next sync
    d.advance(0.5)


SCENARIOS: list[tuple[str, dict, Any, dict]] = []


def add(name, cfg, script, **kw):
    SCENARIOS.append((name, cfg, script, kw))


for _mode in ("hard_bypass", "tripple_track", "linear", "patchbay"):
    add(f"boot: {_mode}", config(_mode), s_boot)
add("boot: observer does not touch the graph", config("hard_bypass"), s_boot, mode="observer")
add("user edits: add, drag, remove, stray cable", config("hard_bypass"), s_user_edits)
add("user edits (tripple_track)", config("tripple_track"), s_user_edits)
add("drag: debounce, unknown label, sub-pixel move", config("hard_bypass"), s_drag_reorder)
add("cables: cut, extra, resetConnections", config("hard_bypass"), s_user_cuts_cable)
add("whitelist: not listed is removed, not installed is ignored", config("hard_bypass"), s_unsupported)
add("requests: add_at / add / move / remove", config("hard_bypass"), s_requests)
add("requests (patchbay): no pre-connect, no routing", config("patchbay"), s_requests)
add("requests (observer): no routing, no normalization", config("hard_bypass"), s_requests, mode="observer")
add("clear", config("hard_bypass"), s_clear)
add("reload: loading_start / remove :all", config("hard_bypass"), s_reload)
add("hardware ports: order, duplicates, unknown direction, removal", config("hard_bypass"), s_hw_ports)
add(
    "hardware: disable_ports and join",
    config("hard_bypass", hw={"disable_ports": ["capture_2", "playback_2"], "join_inputs": True, "join_outputs": True}),
    s_boot,
)
add(
    "plugin config: join flags and disabled ports",
    config(
        "tripple_track",
        plugins=[
            {"name": "Mono", "uri": "urn:mono", "join_inputs": True},
            {"name": "Stereo", "uri": "urn:stereo", "disable_ports": ["in_r", "out_r"]},
            {"name": "Synth", "uri": "urn:synth", "join_outputs": True},
            {"name": "Dash", "uri": "urn:fx/with-dash#frag", "disable_ports": ["cv_in"]},
        ],
    ),
    s_big_rows,
)
add("rows: moves across rows", config("hard_bypass"), s_big_rows)
add("rows: moves across rows (tripple_track)", config("tripple_track"), s_big_rows)
add("remove refused by MOD", config("hard_bypass"), s_remove_fails, fail_remove=True)


def build() -> dict:
    return {
        "doc": "Replay vectors for the router engine, from the real Python Rack. See tests/gen_engine_golden.py.",
        "alphabet": ALPHABET,
        "effects": {u: {"data": e, "size": list(sz)} for u, (e, sz) in EFFECTS.items()},
        "cases": [run(name, cfg, script, **kw) for name, cfg, script, kw in SCENARIOS],
    }


def render(data: dict) -> str:
    head = {k: v for k, v in data.items() if k != "cases"}
    lines = [json.dumps(c, ensure_ascii=False, separators=(",", ":")) for c in data["cases"]]
    return (
        json.dumps(head, ensure_ascii=False, separators=(",", ":"))[:-1] + ',"cases":[\n' + ",\n".join(lines) + "\n]}\n"
    )


def main() -> int:
    text = render(build())
    if "--check" in sys.argv:
        if not GOLDEN.exists() or GOLDEN.read_text() != text:
            print("tests/golden/engine.json is out of date: run `uv run python tests/gen_engine_golden.py`")
            return 1
        print("engine golden is up to date")
        return 0
    GOLDEN.write_text(text)
    print(f"wrote {GOLDEN.relative_to(ROOT)}: {len(SCENARIOS)} scenarios")
    return 0


if __name__ == "__main__":
    sys.exit(main())
