"""The committed WS server vectors must match what the real Python pydantic validation errors produces (see gen_pydantic_golden.py).

If this fails after an intentional change of the config models, regenerate (`uv run python tests/gen_pydantic_golden.py`) and make the
TypeScript server (web/src/core/pydantic.ts) follow: its test (web/tests/pydantic.test.js) replays the same file.
"""

import importlib.util
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("gen_pydantic_golden", HERE / "gen_pydantic_golden.py")
gen = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
spec.loader.exec_module(gen)  # type: ignore[union-attr]


def test_golden_is_up_to_date():
    assert gen.GOLDEN.read_text() == gen.render(gen.build())
