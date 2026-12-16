"""Golden vectors for the rack WebSocket server (RackWSServer in src/mod_rack/service.py), produced by the REAL Python code.

A real `Rack` (mock MOD, manual timers: see gen_engine_golden.py) with a real `RackWSServer` on top; the clients are in-memory fakes that
feed `_handle_client` raw text frames. Every scenario is a list of steps (a client connects / sends a frame / disconnects, MOD sends an event, a
direct call on the rack, time passes); for each step the generator records what every client received and what the rack sent to MOD.

The Node server (web/src/node/ws-server.ts) replays the same steps; its test (web/tests/node-ws-server.test.js) compares the JSON that was
received (parsed: Python prints 1.0 where JS prints 1) and the commands to MOD. Python is the reference.

Usage:
    uv run python tests/gen_wsserver_golden.py            # (re)write tests/golden/wsserver.json
    uv run python tests/gen_wsserver_golden.py --check    # exit 1 if the file is out of date
"""

from __future__ import annotations

import asyncio
import importlib.util
import itertools
import json
import os
import secrets
import sys
import tempfile
import types
from pathlib import Path
from typing import Any

import mod_rack.rack as rack_mod
import mod_rack.service as service
from mod_rack.rack import OrchestratorMode, Rack
from mod_rack.schema.config import Config

ROOT = Path(__file__).resolve().parent.parent
GOLDEN = ROOT / "tests" / "golden" / "wsserver.json"

_spec = importlib.util.spec_from_file_location("gen_engine_golden", ROOT / "tests" / "gen_engine_golden.py")
eg = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
sys.modules["gen_engine_golden"] = eg
_spec.loader.exec_module(eg)  # type: ignore[union-attr]


class FakeSocket:
    """What `_handle_client` needs of a websockets ServerConnection."""

    def __init__(self, cid: str):
        self.cid = cid
        self.inbox: asyncio.Queue = asyncio.Queue()
        self.sent: list[str] = []
        self.remote_address = ("test", cid)

    async def send(self, message: str):
        self.sent.append(message)

    def __aiter__(self):
        return self

    async def __anext__(self):
        item = await self.inbox.get()
        if item is None:
            raise StopAsyncIteration
        return item


class SyncThread:
    """threading.Thread that runs its target at once (the server starts `reconnect_seamless` in a thread)."""

    def __init__(self, target=None, args=(), kwargs=None, daemon=None):
        self.target, self.args, self.kwargs = target, args, kwargs or {}

    def start(self):
        self.target(*self.args, **self.kwargs)


class ServerDriver:
    def __init__(self, drv: eg.Driver, server: service.RackWSServer):
        self.drv, self.server = drv, server
        self.sockets: dict[str, FakeSocket] = {}
        self.tasks: dict[str, asyncio.Task] = {}
        self.steps: list[dict] = []

    async def settle(self):
        for _ in range(8):
            await asyncio.sleep(0.01)

    async def step(self, op: dict, action):
        """Run an action, then record what each client got and the commands to MOD since the last step."""
        before = {c: len(s.sent) for c, s in self.sockets.items()}
        ncmd = len(self.drv.commands)
        action()
        self.drv.drain()
        await self.settle()
        rec = dict(op)
        rec["received"] = {c: s.sent[before.get(c, 0) :] for c, s in self.sockets.items() if s.sent[before.get(c, 0) :]}
        rec["commands"] = self.drv.commands[ncmd:]
        closed = [c for c, t in self.tasks.items() if t.done()]
        if closed:
            rec["closed"] = closed
            for c in closed:  # a handler that raised has ended its connection
                exc = self.tasks[c].exception()
                rec["error"] = type(exc).__name__ if exc else None
                del self.tasks[c]
                del self.sockets[c]
        self.steps.append(rec)

    # -- ops --
    async def connect(self, cid: str):
        sock = FakeSocket(cid)
        self.sockets[cid] = sock
        self.tasks[cid] = asyncio.get_running_loop().create_task(self.server._handle_client(sock))  # type: ignore[arg-type]
        await self.step({"op": "connect", "client": cid}, lambda: None)

    async def send(self, cid: str, raw: Any):
        text = raw if isinstance(raw, str) else json.dumps(raw)
        await self.step({"op": "send", "client": cid, "raw": text}, lambda: self.sockets[cid].inbox.put_nowait(text))

    async def disconnect(self, cid: str):
        def act():
            self.sockets[cid].inbox.put_nowait(None)

        await self.step({"op": "disconnect", "client": cid}, act)
        self.tasks.pop(cid, None)
        self.sockets.pop(cid, None)

    async def mod(self, text: str, dt: float = 0.0):
        await self.step({"op": "mod", "ws": text, "dt": dt}, lambda: self.drv.ws(text, dt))

    async def advance(self, dt: float):
        await self.step({"op": "advance", "dt": dt}, lambda: self.drv.advance(dt))

    async def call(self, method: str, *args):
        await self.step({"op": "call", "call": [method, *args]}, lambda: self.drv.call(method, *args))


def _effect_image(uri, filename="screenshot.png"):
    return b"\x89PNG:" + uri.encode() if uri in eg.EFFECTS else None


async def run_scenario(
    name: str, cfg: dict, script, *, config_path: str | None = "cfg/config.toml", files: dict | None = None
) -> dict:
    drv = eg.Driver()
    eg.FakeTimer.clock = drv
    counter = itertools.count()
    saved = (rack_mod.Client, rack_mod.threading.Timer, secrets.choice, service.threading)
    drv.client = eg.MockClient(drv)
    drv.client.effect_image = _effect_image  # type: ignore[attr-defined]
    rack_mod.Client = lambda _url=None: drv.client  # type: ignore[assignment]
    rack_mod.threading.Timer = eg.FakeTimer  # type: ignore[misc,assignment]
    secrets.choice = lambda seq: seq[next(counter) % len(seq)]  # type: ignore[assignment]
    service.threading = types.SimpleNamespace(Thread=SyncThread)  # type: ignore[assignment]
    cwd = os.getcwd()
    tmp = tempfile.mkdtemp(prefix="wsgolden-")
    os.chdir(tmp)
    try:
        for rel, text in (files or {}).items():
            p = Path(rel)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(text, encoding="utf-8")
        drv.rack = Rack(config=Config.model_validate(cfg), mode=OrchestratorMode.MANAGER)
        drv.rack._connections = eg.InsertionOrderedSet()  # type: ignore[assignment]
        drv.open()
        server = service.RackWSServer(drv.rack, config_path=Path(config_path) if config_path else None)
        server._loop = asyncio.get_running_loop()
        sd = ServerDriver(drv, server)
        await script(sd)
        sd.drv.advance(1.0)
        await sd.settle()
        written = {
            rel: Path(rel).read_text(encoding="utf-8")
            for rel in sorted(str(p) for p in Path(".").rglob("*") if p.is_file())
        }
        return {
            "name": name,
            "config": cfg,
            "config_path": config_path,
            "files": files or {},
            "steps": sd.steps,
            "written": written,
        }
    finally:
        os.chdir(cwd)
        rack_mod.Client, rack_mod.threading.Timer, secrets.choice, service.threading = saved  # type: ignore[misc,assignment]


# ---------------------------------------------------------------------------------------------------------------------
# scenarios
# ---------------------------------------------------------------------------------------------------------------------

CHAIN3 = eg.CHAIN3


async def boot(sd: ServerDriver, chain=CHAIN3):
    drv = sd.drv
    drv.ws("loading_start")
    for m in eg.HW:
        drv.ws(m)
    for label, uri, x, y in chain:
        drv.ws(f"add /graph/{label} {uri} {x}.0 {y}.0 0.0")
    drv.ws("loading_end")
    drv.advance(0.5)
    await sd.settle()


async def sc_connect(sd):
    await sd.connect("c1")  # empty rack: order + config
    await boot(sd)
    await sd.connect("c2")
    await sd.send("c1", {"cmd": "order"})
    await sd.disconnect("c1")
    await sd.mod("param_set /graph/b_mono gain 3.5")  # only c2 hears it


async def sc_queries(sd):
    await boot(sd)
    await sd.connect("c1")
    await sd.send("c1", {"cmd": "list"})
    await sd.send("c1", {"cmd": "thumb", "uri": "urn:mono"})
    await sd.send("c1", {"cmd": "thumb", "uri": "urn:unknown"})  # no image: data null
    await sd.send("c1", {"cmd": "order"})


async def sc_param_bypass_mv(sd):
    await boot(sd)
    await sd.connect("c1")
    await sd.connect("c2")
    await sd.send("c1", {"cmd": "param", "label": "b_mono", "symbol": "gain", "value": 6.5})
    await sd.send("c1", {"cmd": "param", "label": "b_mono", "symbol": "gain", "value": 100})  # clamped by the setter
    await sd.send("c1", {"cmd": "param", "label": "b_mono", "symbol": "mode", "value": 1.6})
    await sd.send(
        "c1", {"cmd": "param", "label": "a_stereo", "symbol": "level", "value": -3.0}
    )  # an OUTPUT control: refused
    await sd.send("c1", {"cmd": "param", "label": "a_stereo", "symbol": "hidden", "value": 0.5})  # not a control
    await sd.send("c1", {"cmd": "param", "label": "nope", "symbol": "gain", "value": 1.0})  # no such plugin
    await sd.send("c1", {"cmd": "bypass", "label": "b_mono", "bypassed": True})
    await sd.send("c1", {"cmd": "bypass", "label": "b_mono"})  # bypassed defaults to false
    await sd.send("c1", {"cmd": "bypass", "label": "nope", "bypassed": True})
    await sd.mod("param_set /graph/b_mono :bypass 1")  # MOD tells: bypass event to everyone
    await sd.mod("output_set /graph/a_stereo level -12.5")
    await sd.send("c2", {"cmd": "mv", "from_idx": 0, "to_idx": 2})
    await sd.advance(0.5)
    await sd.send("c2", {"cmd": "mv", "from_idx": 0})  # missing index: warning, the connection stays
    await sd.send("c2", {"cmd": "mv", "from_idx": 5, "to_idx": 0})  # out of range: ignored by the rack
    await sd.send("c2", {"cmd": "order"})


async def sc_protocol_errors(sd):
    await boot(sd)
    await sd.connect("c1")
    await sd.send("c1", "this is not json")
    await sd.send("c1", {"cmd": "nope"})
    await sd.send("c1", {})
    await sd.send("c1", {"cmd": None})
    await sd.send("c1", {"cmd": 5})
    await sd.send("c1", {"cmd": "param", "label": "b_mono", "symbol": "gain", "value": None})  # setter fails on None
    await sd.connect("c2")
    await sd.send("c2", 5)  # not an object: the handler raises
    await sd.connect("c3")
    await sd.send("c3", [1, 2])
    await sd.send("c1", {"cmd": "order"})  # c1 still works


async def sc_order_changes(sd):
    await boot(sd)
    await sd.connect("c1")
    await sd.connect("c2")
    await sd.mod("add /graph/z_dash urn:fx/with-dash#frag 2000.0 100.0 0.0", 0.3)
    await sd.advance(0.5)
    await sd.mod("plugin_pos /graph/b_mono 100.0 100.0", 0.2)
    await sd.advance(0.5)
    await sd.mod("remove /graph/a_stereo", 0.2)
    await sd.advance(0.5)
    await sd.disconnect("c2")
    await sd.mod("remove /graph/z_dash", 0.2)
    await sd.advance(0.5)


PLUGIN_NEW = {
    "name": "New",
    "uri": "urn:new",
    "category": ["x"],
    "disable_ports": [],
    "join_inputs": False,
    "join_outputs": True,
}


async def sc_config(sd):
    await boot(sd)
    await sd.connect("c1")
    await sd.connect("c2")
    await sd.send("c1", {"cmd": "config_get"})
    await sd.send("c1", {"cmd": "config_set", "rack": {"filter_gui_controls": False}})
    await sd.send("c1", {"cmd": "config_set", "rack": {"routing_mode": "linear"}})  # re-routes the graph
    await sd.advance(0.5)
    await sd.send("c1", {"cmd": "config_set", "rack": {"routing_mode": "nope"}})  # error, only to c1
    await sd.send(
        "c1", {"cmd": "config_set", "rack": {"routing_mode": "tripple_track", "filter_gui_controls": "maybe"}}
    )
    await sd.send("c1", {"cmd": "config_set", "rack": {"filter_gui_controls": "yes"}})  # lax bool
    await sd.send("c1", {"cmd": "config_set", "rack": 5})
    await sd.send("c1", {"cmd": "config_set", "rack": None})
    await sd.send("c1", {"cmd": "config_set", "rack": [1]})
    await sd.send(
        "c1", {"cmd": "config_set", "hardware": {"disable_ports": ["capture_2"], "join_inputs": True}}
    )  # restart required
    await sd.send("c1", {"cmd": "config_set", "hardware": {"disable_ports": [1], "join_inputs": 3}})
    await sd.send("c1", {"cmd": "config_set", "hardware": {"disable_ports": "capture_2"}})
    await sd.send("c1", {"cmd": "config_set"})  # nothing to set: dirty
    await sd.send("c1", {"cmd": "plugin_allow", "plugin": PLUGIN_NEW})
    await sd.send("c1", {"cmd": "plugin_allow", "plugin": PLUGIN_NEW})  # already there: no change
    await sd.send("c1", {"cmd": "plugin_allow", "plugin": {"name": "Min", "uri": "urn:min"}})  # defaults filled in
    await sd.send("c1", {"cmd": "plugin_allow", "plugin": {}})
    await sd.send(
        "c1", {"cmd": "plugin_allow", "plugin": {"name": 1, "uri": "u", "category": "x", "join_inputs": "maybe"}}
    )
    await sd.send("c1", {"cmd": "plugin_allow", "plugin": {"name": "A" * 80, "uri": "urn:long", "category": [1, 2]}})
    await sd.send("c1", {"cmd": "plugin_allow", "plugin": "text"})
    await sd.send("c1", {"cmd": "plugin_allow", "plugin": None})
    await sd.send("c1", {"cmd": "plugin_allow", "plugin": [1]})
    await sd.send("c1", {"cmd": "plugin_allow"})  # KeyError
    await sd.send(
        "c1",
        {
            "cmd": "plugin_set",
            "uri": "urn:new",
            "fields": {"name": "Renamed", "uri": "urn:ignored", "category": ["a", "b"]},
        },
    )
    await sd.send("c1", {"cmd": "plugin_set", "uri": "urn:nope", "fields": {"name": "x"}})
    await sd.send("c1", {"cmd": "plugin_set", "uri": "urn:new", "fields": {"join_inputs": "perhaps"}})
    await sd.send("c1", {"cmd": "plugin_set", "uri": "urn:new", "fields": 5})
    await sd.send("c1", {"cmd": "plugin_set", "uri": "urn:new"})
    await sd.send("c1", {"cmd": "plugin_deny", "uri": "urn:min"})
    await sd.send("c1", {"cmd": "plugin_deny", "uri": "urn:min"})  # not there any more
    await sd.send("c1", {"cmd": "plugin_deny"})
    await sd.send("c1", {"cmd": "config_save"})
    await sd.send("c2", {"cmd": "config_get"})


async def sc_config_save_no_path(sd):
    await boot(sd)
    await sd.connect("c1")
    await sd.send("c1", {"cmd": "config_set", "rack": {"filter_gui_controls": False}})
    await sd.send("c1", {"cmd": "config_save"})  # refused: no config path


async def sc_config_save_existing(sd):
    await boot(sd)
    await sd.connect("c1")
    await sd.send("c1", {"cmd": "plugin_allow", "plugin": PLUGIN_NEW})
    await sd.send("c1", {"cmd": "config_save"})  # overwrites the file
    await sd.send("c1", {"cmd": "config_get"})  # dirty is false again


SCENARIOS: list[tuple[str, Any, dict]] = [
    ("connect + broadcast to the rest", sc_connect, {}),
    ("order, list, thumb", sc_queries, {}),
    ("param, bypass, mv", sc_param_bypass_mv, {}),
    ("protocol errors", sc_protocol_errors, {}),
    ("order changes pushed to every client", sc_order_changes, {}),
    ("config commands", sc_config, {}),
    ("config_save without a path", sc_config_save_no_path, {"config_path": None}),
    ("config_save overwrites the file", sc_config_save_existing, {"files": {"cfg/config.toml": "# old\n"}}),
]


def build() -> dict:
    out = []
    for name, script, kw in SCENARIOS:
        out.append(asyncio.run(run_scenario(name, eg.config("hard_bypass"), script, **kw)))
    return {"scenarios": out}


def render(data: dict) -> str:
    return json.dumps(data, indent=1, ensure_ascii=False) + "\n"


def main() -> int:
    text = render(build())
    if "--check" in sys.argv:
        if not GOLDEN.exists() or GOLDEN.read_text() != text:
            print(f"{GOLDEN} is out of date: run uv run python tests/gen_wsserver_golden.py")
            return 1
        return 0
    GOLDEN.write_text(text)
    print(f"wrote {GOLDEN}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
