"""The shipped TOML configs must load with the real schema (config_modep.toml had string categories and failed)."""

from pathlib import Path

import pytest

from mod_rack.schema.config import Config

ROOT = Path(__file__).resolve().parent.parent


@pytest.mark.parametrize("path", [ROOT / "config_modep.toml", ROOT / "src/mod_rack/assets/config_example.toml"])
def test_shipped_config_loads(path: Path):
    cfg = Config.load(path)
    assert cfg.plugins
    assert all(isinstance(p.category, list) for p in cfg.plugins)
