"""The committed controls vectors must match what the real Python PortControl produces (see gen_controls_golden.py).

If this fails after an intentional change of the control ports, regenerate (`uv run python tests/gen_controls_golden.py`) and make
the TypeScript port (web/src/core/controls.ts) follow: its test (web/tests/port-control.test.js) replays the same file.
"""

import importlib.util
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("gen_controls_golden", HERE / "gen_controls_golden.py")
gen = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
spec.loader.exec_module(gen)  # type: ignore[union-attr]


def test_golden_is_up_to_date():
    assert gen.GOLDEN.read_text() == gen.render(gen.build())
