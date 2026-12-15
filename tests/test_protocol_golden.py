"""The committed protocol vectors must match what the real Python client code produces (see gen_protocol_golden.py).

If this fails after an intentional change to WsProtocol / Client / WsClient, regenerate (`uv run python tests/gen_protocol_golden.py`)
and make the TypeScript port (web/src/core/protocol.ts) follow: its test (web/tests/protocol.test.js) reads the same file.
"""

import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("gen_protocol_golden", HERE / "gen_protocol_golden.py")
gen = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
spec.loader.exec_module(gen)  # type: ignore[union-attr]


def test_golden_is_up_to_date():
    assert gen.GOLDEN.read_text() == gen.render(gen.build())


def test_golden_covers_events_and_requests():
    data = json.loads(gen.GOLDEN.read_text())
    types = {c["event"]["type"] for c in data["parse"] if c["event"]}
    assert {
        "add",
        "remove",
        "removeAll",
        "connect",
        "disconnect",
        "param",
        "output",
        "pos",
        "hwPort",
        "hwPortRemove",
        "loadingEnd",
    } <= types
    assert {c["call"] for c in data["rest"]} >= {"effect_add", "effect_connect", "effect_disconnect", "effect_position"}
    assert any(c["event"] is None for c in data["parse"])
