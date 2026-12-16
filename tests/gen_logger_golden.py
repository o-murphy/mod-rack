"""Golden vectors for the logger (src/mod_rack/logger.py), produced by the REAL Python `logging` setup.

The Node adapter re-implements it in TypeScript (web/src/node/logger.ts); web/tests/node-logger.test.js replays every case:
a list of steps (set a level, log through a named child logger with `%`-style arguments, truncate, ColorPrint) and the exact
text each step wrote to the console handler / stdout. Python is the reference.

Usage:
    uv run python tests/gen_logger_golden.py            # (re)write tests/golden/logger.json
    uv run python tests/gen_logger_golden.py --check    # exit 1 if the file is out of date
"""

from __future__ import annotations

import contextlib
import io
import json
import logging
import sys
from pathlib import Path

from mod_rack.logger import ColorPrint, console_handler, logger, truncate

ROOT = Path(__file__).resolve().parent.parent
GOLDEN = ROOT / "tests" / "golden" / "logger.json"

LOG_ARGS: list[tuple[str, tuple]] = [
    ("plain message", ()),
    ("100% sure", ()),
    ("value %s", ("text",)),
    ("value %s", (None,)),
    ("value %s", (True,)),
    ("value %s", (42,)),
    ("value %s", (0.5,)),
    ("value %s", ([1, "a", None],)),
    ("value %s", ({"k": "v", "n": 1},)),
    ("value %r", ("it's",)),
    ("value %r", ('say "hi"',)),
    ("value %r", ("tab\there\nnl",)),
    ("value %r", (None,)),
    ("value %r", ([True, 2.5],)),
    ("%d items, %i more", (3, 4)),
    ("%d", (7.9,)),
    ("%d", (-7.9,)),
    ("%s -> %s (%d%%)", ("a", "b", 50)),
    ("[MOD HTTP] Detected MOD Version: %s", ("0.14.4",)),
    ("[CONFIG] Config file %s not found, using defaults", ("/x/config.toml",)),
]

LEVELS = ["debug", "info", "warning", "error", "critical"]
NAMES = ["mod_rack.rack", "mod_rack.schema.config", "mod_rack.mod_client", "a.b.c"]


def capture():
    buf = io.StringIO()
    console_handler.stream = buf
    return buf


def build() -> dict:
    cases = []
    child = {n: logger.getChild(n) for n in NAMES}
    for root_level in ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"):
        logger.setLevel(getattr(logging, root_level))
        steps = []
        for name in NAMES[:2]:
            for lvl in LEVELS:
                for msg, args in LOG_ARGS:
                    buf = capture()
                    getattr(child[name], lvl)(msg, *args)
                    steps.append(
                        {"op": "log", "name": name, "level": lvl, "msg": msg, "args": list(args), "out": buf.getvalue()}
                    )
        cases.append({"root_level": root_level, "steps": steps})

    # a child with its own level beats the root's
    logger.setLevel(logging.INFO)
    child["a.b.c"].setLevel(logging.DEBUG)
    steps = []
    for lvl in LEVELS:
        buf = capture()
        getattr(child["a.b.c"], lvl)("own level %s", lvl)
        steps.append(
            {"op": "log", "name": "a.b.c", "level": lvl, "msg": "own level %s", "args": [lvl], "out": buf.getvalue()}
        )
    child["a.b.c"].setLevel(logging.NOTSET)
    cases.append({"root_level": "INFO", "child_level": {"a.b.c": "DEBUG"}, "steps": steps})

    tr = []
    for obj in ["short", "x" * 150, "a\nb", [1, 2, 3], {"a": 1}, None, True, "it's", list(range(60))]:
        tr.append({"obj": obj, "out": truncate(obj)})
    tr.append({"obj": "x" * 30, "max": 10, "out": truncate("x" * 30, 10)})

    cp = []
    logger.setLevel(logging.DEBUG)
    cprint = ColorPrint(logger.getChild("mod_rack.rack"))
    for method in ("green", "blue", "red", "yellow"):
        for level in (None, logging.INFO):
            buf = capture()
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                getattr(cprint, method)("msg ■ x", *([] if level is None else [level]))
            cp.append(
                {
                    "method": method,
                    "level": None if level is None else "INFO",
                    "stdout": out.getvalue(),
                    "log": buf.getvalue(),
                }
            )
    logger.setLevel(logging.INFO)
    return {"cases": cases, "truncate": tr, "colorprint": cp}


def render(data: dict) -> str:
    return json.dumps(data, indent=1, ensure_ascii=False) + "\n"


def main() -> int:
    text = render(build())
    if "--check" in sys.argv:
        if not GOLDEN.exists() or GOLDEN.read_text() != text:
            print(f"{GOLDEN} is out of date: run uv run python tests/gen_logger_golden.py")
            return 1
        return 0
    GOLDEN.write_text(text)
    print(f"wrote {GOLDEN}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
