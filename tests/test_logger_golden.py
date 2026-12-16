"""The committed logger vectors must match what the real Python logger produces (see gen_logger_golden.py).

If this fails after an intentional change of the logger, regenerate (`uv run python tests/gen_logger_golden.py`) and make
the TypeScript port (web/src/node/logger.ts) follow: its test (web/tests/node-logger.test.js) replays the same file.
"""

import importlib.util
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("gen_logger_golden", HERE / "gen_logger_golden.py")
gen = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
spec.loader.exec_module(gen)  # type: ignore[union-attr]


def test_golden_is_up_to_date():
    assert gen.GOLDEN.read_text() == gen.render(gen.build())
