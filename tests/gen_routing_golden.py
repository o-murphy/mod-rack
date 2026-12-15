"""Golden vectors for the routing core, produced by the REAL Python code (the reference implementation).

The web client re-implements the same pure functions in TypeScript (web/src/js/routing.ts) and its test
(web/tests/routing.test.js) must reproduce every vector below. Python is the reference: when the two disagree,
the TypeScript is wrong.

What is covered (all pure, no MOD connection):
  * order    : GridLayoutManager.sort_slots        (row clustering with Y_THRESHOLD, then x, then label)
  * layout   : GridLayoutManager.normalize         (grid coordinates, depends on slot sizes)
  * move     : GridLayoutManager.move_slot
  * insert   : GridLayoutManager.get_insertion_coords / get_new_row_coords
  * pairs    : RoutingManager.get_connection_pairs (ordered pairs, parity rule, join flags)
  * chain    : RoutingManager.calculate_chain_connections for every routing mode, on the SORTED chain
               (the orchestrator sorts the slots before it reconnects)
  * plan     : RoutingManager.plan_chain: what to connect / disconnect given the links that exist now

Usage:
    uv run python tests/gen_routing_golden.py            # (re)write tests/golden/routing.json
    uv run python tests/gen_routing_golden.py --check    # exit 1 if the file is out of date
"""

from __future__ import annotations

import json
import random
import sys
from pathlib import Path
from types import SimpleNamespace

from mod_rack.rack import GridLayoutManager, HardwareSlot, RoutingManager
from mod_rack.schema.config import RoutingMode
from mod_rack.schema.effect import PortDirection

GOLDEN = Path(__file__).parent / "golden" / "routing.json"
SEED = 20260101
MODES = [m.value for m in RoutingMode]
KINDS = ("audio", "midi", "cv")


class FakeSlot:
    """Duck-types PluginSlot: only what GridLayoutManager / RoutingManager read."""

    def __init__(self, spec: dict):
        self.label = spec["label"]
        self.pos_x = spec["x"]
        self.pos_y = spec["y"]
        self.size = tuple(spec["size"])
        for k in KINDS:
            setattr(self, f"{k}_inputs", [f"{self.label}/{p}" for p in spec["ports"][k]["in"]])
            setattr(self, f"{k}_outputs", [f"{self.label}/{p}" for p in spec["ports"][k]["out"]])
        self.join_inputs = spec["join_in"]
        self.join_outputs = spec["join_out"]

    def __hash__(self):
        return hash(self.label)

    def __eq__(self, other):
        return isinstance(other, FakeSlot) and self.label == other.label


def hw_slot(direction: PortDirection, spec: dict) -> HardwareSlot:
    cfg = SimpleNamespace(join_inputs=spec["join"], join_outputs=spec["join"])
    hw = HardwareSlot(direction, cfg)  # type: ignore[arg-type]
    hw.audio_ports = list(spec["audio"])
    hw.midi_ports = list(spec["midi"])
    hw.cv_ports = list(spec["cv"])
    return hw


def snapshot_slots(snapshot: dict) -> list[FakeSlot]:
    return [FakeSlot(s) for s in snapshot["slots"]]


def positions(result: dict) -> dict[str, list[float]]:
    return {s.label: [float(x), float(y)] for s, (x, y) in result.items()}


def pair_list(pairs) -> list[list[str]]:
    return [list(p) for p in pairs]


def expected_chain(snapshot: dict) -> dict:
    slots = snapshot_slots(snapshot)
    ordered = GridLayoutManager.sort_slots(slots)
    out: dict = {
        "order": [s.label for s in ordered],
        "layout": positions(GridLayoutManager.normalize(list(slots))),
        "connections": {},
    }
    hw_in = hw_slot(PortDirection.INPUT, snapshot["hw_in"])
    hw_out = hw_slot(PortDirection.OUTPUT, snapshot["hw_out"])
    for mode in MODES:
        res = RoutingManager.calculate_chain_connections(ordered, hw_in, hw_out, RoutingMode(mode))
        out["connections"][mode] = None if res is None else sorted(pair_list(res))
    return out


def chain_case(name: str, snapshot: dict) -> dict:
    return {"kind": "chain", "name": name, "snapshot": snapshot, "expected": expected_chain(snapshot)}


def slot(label, x, y, *, size=(300, 150), a=(0, 0), m=(0, 0), c=(0, 0), join_in=False, join_out=False, ports=None):
    """a / m / c = (inputs, outputs) counts for audio / midi / cv; ports = explicit names."""

    def names(prefix: str, n: int) -> list[str]:
        return [f"{prefix}_{i + 1}" for i in range(n)]

    pp = ports or {
        "audio": {"in": names("in", a[0]), "out": names("out", a[1])},
        "midi": {"in": names("midi_in", m[0]), "out": names("midi_out", m[1])},
        "cv": {"in": names("cv_in", c[0]), "out": names("cv_out", c[1])},
    }
    return {"label": label, "x": x, "y": y, "size": list(size), "ports": pp, "join_in": join_in, "join_out": join_out}


def hw(a=0, m=0, c=0, join=False, tag="hw"):
    return {
        "audio": [f"{tag}/audio_{i + 1}" for i in range(a)],
        "midi": [f"{tag}/midi_{i + 1}" for i in range(m)],
        "cv": [f"{tag}/cv_{i + 1}" for i in range(c)],
        "join": join,
    }


def snap(slots, hw_in=None, hw_out=None):
    return {"hw_in": hw_in or hw(a=2, m=1, tag="capture"), "hw_out": hw_out or hw(a=2, tag="playback"), "slots": slots}


def curated_chain_cases() -> list[dict]:
    S = []
    S.append(("empty chain", snap([])))
    S.append(("one stereo effect", snap([slot("fx", 150, 100, a=(2, 2))])))
    S.append(("mono effect between stereo hardware (parity rule)", snap([slot("fx", 150, 100, a=(1, 1))])))
    S.append(("stereo in, mono out (parity mismatch -> all to all)", snap([slot("fx", 150, 100, a=(2, 1))])))
    S.append(
        (
            "three effects in a row",
            snap([slot("a", 150, 100, a=(2, 2)), slot("b", 650, 100, a=(2, 2)), slot("c", 1150, 100, a=(2, 2))]),
        )
    )
    S.append(("mono chain on stereo hardware", snap([slot("a", 150, 100, a=(1, 1)), slot("b", 650, 100, a=(1, 1))])))
    S.append(
        (
            "join flags on the plugin",
            snap([slot("a", 150, 100, a=(2, 2), join_in=True), slot("b", 650, 100, a=(2, 2), join_out=True)]),
        )
    )
    S.append(
        (
            "hardware join",
            snap(
                [slot("a", 150, 100, a=(4, 4))],
                hw_in=hw(a=4, tag="capture") | {"join": True},
                hw_out=hw(a=4, tag="playback") | {"join": True},
            ),
        )
    )
    S.append(("quad in, stereo out (grouped)", snap([slot("a", 150, 100, a=(4, 2))], hw_in=hw(a=4, tag="capture"))))
    S.append(("stereo in, quad out (grouped)", snap([slot("a", 150, 100, a=(2, 4)), slot("b", 650, 100, a=(4, 2))])))
    S.append(
        (
            "midi only plugin passes audio around it",
            snap([slot("fx", 150, 100, a=(2, 2)), slot("arp", 650, 100, m=(1, 1)), slot("fx2", 1150, 100, a=(2, 2))]),
        )
    )
    S.append(
        (
            "midi controller feeding a synth",
            snap(
                [slot("arp", 150, 100, m=(1, 1)), slot("synth", 650, 100, m=(1, 0), a=(0, 2))],
                hw_in=hw(a=0, m=1, tag="capture"),
            ),
        )
    )
    S.append(
        ("cv lfo to a distortion", snap([slot("lfo", 150, 100, c=(0, 1)), slot("ds", 650, 100, a=(2, 2), c=(1, 0))]))
    )
    S.append(
        (
            "sink without outputs in the middle",
            snap([slot("a", 150, 100, a=(2, 2)), slot("meter", 650, 100, a=(2, 0)), slot("b", 1150, 100, a=(2, 2))]),
        )
    )
    S.append(
        (
            "source without inputs in the middle",
            snap([slot("a", 150, 100, a=(2, 2)), slot("osc", 650, 100, a=(0, 2)), slot("b", 1150, 100, a=(2, 2))]),
        )
    )
    S.append(("slot without any port", snap([slot("note", 150, 100), slot("fx", 650, 100, a=(2, 2))])))
    S.append(
        ("two rows, second row left of the first", snap([slot("a", 500, 100, a=(2, 2)), slot("b", 150, 150, a=(2, 2))]))
    )
    S.append(
        (
            "row threshold: dy = 200 is the same row",
            snap([slot("a", 500, 100, a=(2, 2)), slot("b", 150, 300, a=(2, 2))]),
        )
    )
    S.append(
        (
            "row threshold: dy = 201 starts a new row",
            snap([slot("a", 500, 100, a=(2, 2)), slot("b", 150, 301, a=(2, 2))]),
        )
    )
    S.append(
        (
            "same coordinates: label decides",
            snap([slot("z", 150, 100, a=(2, 2)), slot("a", 150, 100, a=(2, 2)), slot("m", 150, 100, a=(2, 2))]),
        )
    )
    S.append(
        (
            "labels compare by code point (upper before lower)",
            snap([slot("b", 150, 100, a=(2, 2)), slot("B", 150, 100, a=(2, 2)), slot("a", 150, 100, a=(2, 2))]),
        )
    )
    S.append(
        (
            "row anchor is the first slot of the row, not the average",
            snap([slot("a", 150, 100, a=(2, 2)), slot("b", 600, 290, a=(2, 2)), slot("c", 1050, 480, a=(2, 2))]),
        )
    )
    S.append(
        (
            "wide plugins push the next one right",
            snap([slot("a", 150, 100, size=(900, 150), a=(2, 2)), slot("b", 200, 100, size=(300, 150), a=(2, 2))]),
        )
    )
    S.append(
        (
            "tall plugin pushes the next row down",
            snap([slot("a", 150, 100, size=(300, 600), a=(2, 2)), slot("b", 150, 500, a=(2, 2))]),
        )
    )
    S.append(
        (
            "negative and fractional coordinates",
            snap([slot("a", -40.5, -10.25, a=(2, 2)), slot("b", 10.75, 120.5, a=(2, 2))]),
        )
    )
    return [chain_case(n, s) for n, s in S]


def random_chain_cases(rng: random.Random, count: int) -> list[dict]:
    ys = [0, 50, 99, 100, 101, 150, 199, 200, 201, 299, 300, 301, 400, 500, 700, 1000]
    xs = [0, 70, 150, 151, 500, 501, 650, 1000, 1150, 1500, 2000]
    cases = []
    for k in range(count):
        n = rng.randint(0, 7)
        labels = [f"{rng.choice('abcxyzABC')}{i}" for i in range(n)]
        slots = []
        for lab in labels:
            kinds = {kd: (rng.choice([0, 0, 1, 2, 2, 3, 4]), rng.choice([0, 0, 1, 2, 2, 3, 4])) for kd in KINDS}
            slots.append(
                slot(
                    lab,
                    rng.choice(xs) + rng.choice([0, 0, 0.5]),
                    rng.choice(ys),
                    size=(rng.choice([0, 100, 300, 500, 900]), rng.choice([0, 100, 150, 400])),
                    a=kinds["audio"],
                    m=kinds["midi"] if rng.random() < 0.4 else (0, 0),
                    c=kinds["cv"] if rng.random() < 0.25 else (0, 0),
                    join_in=rng.random() < 0.15,
                    join_out=rng.random() < 0.15,
                )
            )
        rng.shuffle(slots)
        h_in = hw(
            a=rng.choice([0, 1, 2, 2, 4]),
            m=rng.choice([0, 0, 1]),
            c=rng.choice([0, 0, 1]),
            join=rng.random() < 0.2,
            tag="capture",
        )
        h_out = hw(
            a=rng.choice([0, 1, 2, 2, 4]),
            m=rng.choice([0, 0, 1]),
            c=rng.choice([0, 0, 1]),
            join=rng.random() < 0.2,
            tag="playback",
        )
        cases.append(chain_case(f"random {k}", snap(slots, h_in, h_out)))
    return cases


def pairs_cases(rng: random.Random) -> list[dict]:
    cases = []
    for n_out in range(0, 6):
        for n_in in range(0, 6):
            for ji in (False, True):
                for jo in (False, True):
                    outs = [f"o{i + 1}" for i in range(n_out)]
                    ins = [f"i{i + 1}" for i in range(n_in)]
                    got = RoutingManager.get_connection_pairs(ins, outs, ji, jo)
                    cases.append(
                        {
                            "kind": "pairs",
                            "inputs": ins,
                            "outputs": outs,
                            "join_inputs": ji,
                            "join_outputs": jo,
                            "expected": pair_list(got),
                        }
                    )
    return cases


def random_slots(rng: random.Random, n: int) -> list[dict]:
    ys = [0, 100, 150, 200, 300, 301, 500]
    xs = [0, 150, 151, 500, 650, 1000, 1500]
    return [
        slot(
            f"s{i}",
            rng.choice(xs),
            rng.choice(ys),
            size=(rng.choice([0, 100, 300, 600]), rng.choice([50, 150, 400])),
            a=(2, 2),
        )
        for i in range(n)
    ]


def move_cases(rng: random.Random) -> list[dict]:
    cases = []
    for n in range(0, 7):
        for _ in range(6 if n else 1):
            slots = random_slots(rng, n)
            rng.shuffle(slots)
            frm = rng.choice([-1, 0, 0, 1, n - 1, n, n + 2] if n else [0])
            to = rng.choice([-3, 0, 1, n // 2, n - 1, n, n + 3])
            res = GridLayoutManager.move_slot([FakeSlot(s) for s in slots], frm, to)
            cases.append({"kind": "move", "slots": slots, "from": frm, "to": to, "expected": positions(res)})
    return cases


def insert_cases(rng: random.Random) -> list[dict]:
    cases = []
    for n in range(0, 6):
        for _ in range(4 if n else 1):
            slots = random_slots(rng, n)
            rng.shuffle(slots)
            for index in [None, 0, 1, n - 1, n, n + 4]:
                if n == 0 and index not in (None, 0):
                    continue
                x, y = GridLayoutManager.get_insertion_coords([FakeSlot(s) for s in slots], index)
                cases.append({"kind": "insert", "slots": slots, "index": index, "expected": [float(x), float(y)]})
            nx, ny = GridLayoutManager.get_new_row_coords([FakeSlot(s) for s in slots])
            cases.append({"kind": "new_row", "slots": slots, "expected": [float(nx), float(ny)]})
    return cases


def plan_cases(rng: random.Random, count: int) -> list[dict]:
    """The diff reconnect_seamless applies: wanted links against the existing ones (some wanted, some stale)."""
    cases = []
    sources = [c["snapshot"] for c in curated_chain_cases()] + [c["snapshot"] for c in random_chain_cases(rng, count)]
    for snapshot in sources:
        ordered = GridLayoutManager.sort_slots(snapshot_slots(snapshot))
        hw_in = hw_slot(PortDirection.INPUT, snapshot["hw_in"])
        hw_out = hw_slot(PortDirection.OUTPUT, snapshot["hw_out"])
        for mode in MODES:
            wanted = RoutingManager.calculate_chain_connections(ordered, hw_in, hw_out, RoutingMode(mode)) or set()
            current = {p for p in sorted(wanted) if rng.random() < 0.5}
            for _ in range(rng.choice([0, 0, 1, 3])):
                current.add((f"old{rng.randint(0, 3)}/out_1", f"old{rng.randint(0, 3)}/in_1"))
            plan = RoutingManager.plan_chain(ordered, hw_in, hw_out, RoutingMode(mode), set(current))
            cases.append(
                {
                    "kind": "plan",
                    "mode": mode,
                    "snapshot": snapshot,
                    "current": sorted(pair_list(current)),
                    "expected": {"connect": pair_list(plan.connect), "disconnect": pair_list(plan.disconnect)},
                }
            )
    return cases


def build() -> dict:
    rng = random.Random(SEED)
    cases = (
        curated_chain_cases()
        + random_chain_cases(rng, 120)
        + pairs_cases(rng)
        + move_cases(rng)
        + insert_cases(rng)
        + plan_cases(rng, 40)
    )
    return {
        "about": "Generated by tests/gen_routing_golden.py from the Python reference implementation. Do not edit by hand.",
        "constants": {
            k: getattr(GridLayoutManager, k)
            for k in ("X_STEP", "Y_STEP", "X_MIN_SPACING", "Y_MIN_SPACING", "BASE_X", "BASE_Y", "Y_THRESHOLD")
        },
        "modes": MODES,
        "cases": cases,
    }


def render(data: dict) -> str:
    """One case per line: small file, line-based diffs."""
    head = {k: v for k, v in data.items() if k != "cases"}
    lines = [json.dumps(c, ensure_ascii=False, separators=(",", ":")) for c in data["cases"]]
    return (
        json.dumps(head, ensure_ascii=False, separators=(",", ":"))[:-1] + ',"cases":[\n' + ",\n".join(lines) + "\n]}\n"
    )


def main() -> int:
    text = render(build())
    if "--check" in sys.argv:
        if not GOLDEN.exists() or GOLDEN.read_text() != text:
            print(f"{GOLDEN} is out of date: run `uv run python tests/gen_routing_golden.py`")
            return 1
        print("golden is up to date")
        return 0
    GOLDEN.parent.mkdir(parents=True, exist_ok=True)
    GOLDEN.write_text(text)
    print(f"wrote {GOLDEN} ({len(build()['cases'])} cases)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
