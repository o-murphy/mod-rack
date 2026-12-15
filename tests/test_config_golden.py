"""The committed config vectors must match what the real Python schema produces (see gen_config_golden.py).

If this fails after an intentional schema change, regenerate (`uv run python tests/gen_config_golden.py`) and make
the TypeScript port (web/src/core/config.ts) follow: its test (web/tests/config.test.js) reads the same file.
"""

import importlib.util
import json
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("gen_config_golden", HERE / "gen_config_golden.py")
gen = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
spec.loader.exec_module(gen)  # type: ignore[union-attr]


def test_golden_is_up_to_date():
    assert gen.GOLDEN.read_text() == gen.render(gen.build())


def test_golden_has_valid_and_rejected_cases():
    cases = json.loads(gen.GOLDEN.read_text())["cases"]
    errors = {c["expected"]["error"] for c in cases if "error" in c["expected"]}
    assert errors == {"schema", "toml"}
    assert any("config" in c["expected"] for c in cases)
