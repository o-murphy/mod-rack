"""The committed WS server vectors must match what the real Python RackWSServer produces (see gen_wsserver_golden.py).

If this fails after an intentional change of service.py, regenerate (`uv run python tests/gen_wsserver_golden.py`) and make the
TypeScript server (web/src/node/ws-server.ts) follow: its test (web/tests/node-ws-server.test.js) replays the same file.
"""

import importlib.util
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("gen_wsserver_golden", HERE / "gen_wsserver_golden.py")
gen = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
spec.loader.exec_module(gen)  # type: ignore[union-attr]


def test_golden_is_up_to_date():
    assert gen.GOLDEN.read_text() == gen.render(gen.build())
