"""The committed golden vectors must match what the real Python routing code produces (see gen_routing_golden.py).

If this fails after an intentional change to GridLayoutManager / RoutingManager, regenerate the file
(`uv run python tests/gen_routing_golden.py`) and make the TypeScript port (web/src/js/routing.ts) follow:
its test (web/tests/routing.test.js) reads the same file.
"""

import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("gen_routing_golden", HERE / "gen_routing_golden.py")
gen = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
spec.loader.exec_module(gen)  # type: ignore[union-attr]


def test_golden_is_up_to_date():
    assert gen.GOLDEN.read_text() == gen.render(gen.build())


def test_golden_covers_every_kind_and_mode():
    data = json.loads(gen.GOLDEN.read_text())
    kinds = {c["kind"] for c in data["cases"]}
    assert kinds == {"chain", "pairs", "move", "insert", "new_row", "plan"}
    assert data["modes"] == ["linear", "hard_bypass", "tripple_track", "patchbay"]
    assert all(c["expected"]["connections"]["patchbay"] is None for c in data["cases"] if c["kind"] == "chain")
