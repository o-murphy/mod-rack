"""Differential check: random cases, answered by the Python reference, replayed through the TypeScript routing core.

The golden file (tests/golden/routing.json) is the fixed contract; this script looks for what it misses. Not part of the
default test runs (it needs Node and takes a few seconds):

    uv run python tests/routing_diff.py [--seed N] [--count N]

On a mismatch the seed is printed; add the failing case to tests/gen_routing_golden.py (curated list) so it stays covered.
"""

from __future__ import annotations

import argparse
import importlib.util
import os
import random
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("gen_routing_golden", HERE / "gen_routing_golden.py")
gen = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
spec.loader.exec_module(gen)  # type: ignore[union-attr]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--seed", type=int, default=random.SystemRandom().randrange(1, 10**9))
    ap.add_argument("--count", type=int, default=400, help="random chains (moves / insertions are generated on top)")
    args = ap.parse_args()
    rng = random.Random(args.seed)
    data = gen.build()
    data["cases"] = (
        gen.random_chain_cases(rng, args.count) + gen.move_cases(rng) + gen.insert_cases(rng) + gen.plan_cases(rng, 30)
    )
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "random.json"
        path.write_text(gen.render(data))
        env = dict(os.environ, ROUTING_GOLDEN=str(path))
        r = subprocess.run(["node", "--test", "tests/routing.test.js"], cwd=HERE.parent / "web", env=env)
    print(f"seed {args.seed}: {'OK' if r.returncode == 0 else 'MISMATCH'} ({len(data['cases'])} cases)")
    return r.returncode


if __name__ == "__main__":
    sys.exit(main())
