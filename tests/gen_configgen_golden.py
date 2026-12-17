"""Golden vectors for `mod-rack config` (src/mod_rack/config_gen.py), produced by running the REAL Python command.

The MOD client is replaced by a fake that answers `effect_list` with the case's plugins (or raises); everything else is real:
argparse, the known-plugins fixes (assets/plugins.toml), the text templates, the output path rules. Each case records the
exit code, stdout, stderr and every file written (relative to a temporary working directory). The TypeScript port
(web/src/node/config-gen.ts) replays them in web/tests/node-config-gen.test.js. Python's two `logger.info("...:", n)` calls are
broken (a logging error on stderr), so the logger is silenced here and the port logs sensible lines instead.

Usage:
    uv run python tests/gen_configgen_golden.py            # (re)write tests/golden/configgen.json
    uv run python tests/gen_configgen_golden.py --check    # exit 1 if the file is out of date
"""

from __future__ import annotations

import contextlib
import io
import json
import logging
import os
import sys
import tempfile
from pathlib import Path

from mod_rack import config_gen
from mod_rack.logger import logger
from mod_rack.mod_client import DEFAULT_SERVER_URL

ROOT = Path(__file__).resolve().parent.parent
GOLDEN = ROOT / "tests" / "golden" / "configgen.json"

AUTOWAH = "http://drobilla.net/plugins/fomp/autowah"
TRIPLE = "http://drobilla.net/plugins/fomp/triple_chorus"


def plug(uri: str, name: str = "N", brand: str = "B", category: object = ("Utility",), **extra: object) -> dict:
    return {
        "uri": uri,
        "name": name,
        "brand": brand,
        "category": list(category) if isinstance(category, tuple) else category,
        **extra,
    }


MIXED = [
    plug(AUTOWAH, "Auto-wah", "FOMP", ("Filter",)),
    plug("http://example.com/unknown", "Unknown", "Nobody", ("Delay", "Reverb")),
    plug(TRIPLE, "mod name", "mod brand", ("Other",)),
]
QUOTES = [plug("http://example.com/q", 'Say "hi"', "O'Neil", ("It's", 'A"b', "Ünï"))]
NO_BRAND = [{"uri": "http://example.com/x", "name": "n", "category": []}]

CASES: list[dict] = [
    {"argv": [], "plugins": MIXED},
    {"argv": ["--allow-all"], "plugins": MIXED},
    {"argv": ["--allow-all", "--no-fix"], "plugins": MIXED},
    {"argv": ["--no-fix"], "plugins": MIXED},
    {"argv": ["--routing-mode", "linear"], "plugins": MIXED},
    {"argv": ["--routing-mode=patchbay"], "plugins": MIXED},
    {"argv": ["--routing-mode", "bogus"], "plugins": MIXED},
    {"argv": ["--routing"], "plugins": MIXED},
    {"argv": ["-s", "http://10.0.0.5:18181", "-o", "custom.toml"], "plugins": MIXED},
    {"argv": ["--server", "http://modpi.local:18181/"], "plugins": []},
    {"argv": ["-o", "out.txt", "--allow-all"], "plugins": MIXED},
    {"argv": ["-o", "noext", "--allow-all"], "plugins": MIXED},
    {"argv": ["-o", "sub"], "plugins": MIXED, "mkdir": ["sub"]},
    {"argv": ["-o", "missing/dir/config.toml"], "plugins": MIXED},
    {"argv": ["-o", "a.b.c"], "plugins": MIXED},
    {"argv": ["-o", ""], "plugins": MIXED},
    {"argv": ["-o", "."], "plugins": MIXED},
    {"argv": ["--allow-all"], "plugins": QUOTES},
    {"argv": ["--allow-all"], "plugins": NO_BRAND},
    {"argv": ["--allow-all"], "plugins": [plug("http://example.com/c", category=None)]},
    {"argv": ["--allow-all"], "plugins": [plug("http://example.com/c", category=["x", 1, None, 2.5])]},
    {"argv": [], "plugins": []},
    {"argv": [], "error": "boom"},
    {"argv": ["--nope"], "plugins": MIXED},
    {"argv": ["extra"], "plugins": MIXED},
    {"argv": ["-o"], "plugins": MIXED},
    {"argv": ["-h"], "plugins": MIXED},
]


def run_case(case: dict) -> dict:
    class FakeClient:
        def __init__(self, base_url: str | None = DEFAULT_SERVER_URL):
            self.base_url = base_url or DEFAULT_SERVER_URL

        def effect_list(self):
            if "error" in case:
                raise RuntimeError(case["error"])
            return json.loads(json.dumps(case["plugins"]))

    out, err = io.StringIO(), io.StringIO()
    code: int | str | None = None
    old_cwd, old_argv = os.getcwd(), sys.argv
    old_client, old_level = config_gen.Client, logger.level
    old_cols = os.environ.get("COLUMNS")
    os.environ["COLUMNS"] = "80"
    with tempfile.TemporaryDirectory() as tmp:
        os.chdir(tmp)
        for d in case.get("mkdir", []):
            os.mkdir(d)
        config_gen.Client = FakeClient  # type: ignore[misc]
        logger.setLevel(logging.CRITICAL)
        sys.argv = ["mod-rack config", *case["argv"]]
        try:
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                try:
                    config_gen.main()
                except SystemExit as exc:
                    code = exc.code
        finally:
            config_gen.Client = old_client  # type: ignore[misc]
            logger.setLevel(old_level)
            sys.argv = old_argv
            if old_cols is None:
                os.environ.pop("COLUMNS", None)
            else:
                os.environ["COLUMNS"] = old_cols
        files = {}
        for p in sorted(Path(tmp).rglob("*")):
            if p.is_file():
                files[p.relative_to(tmp).as_posix()] = p.read_text()
        os.chdir(old_cwd)
    return {**case, "code": code, "stdout": out.getvalue(), "stderr": err.getvalue(), "files": files}


def build() -> dict:
    return {"python": sys.version.split()[0], "cases": [run_case(c) for c in CASES]}


def render(data: dict) -> str:
    return json.dumps(data, indent=1, ensure_ascii=False) + "\n"


def main() -> int:
    text = render(build())
    if "--check" in sys.argv:
        if not GOLDEN.exists() or GOLDEN.read_text() != text:
            print(f"{GOLDEN} is out of date: run `uv run python tests/gen_configgen_golden.py`")
            return 1
        return 0
    GOLDEN.write_text(text)
    print(f"wrote {GOLDEN}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
