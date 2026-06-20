from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Any

from src.config_store import app_data_dir

# Guards the load-modify-save cycle: the rotation monitor tick, the SKR staking
# refresh, and a manual "Run strategy" can all touch this file from separate
# worker threads. Without the lock, concurrent writers clobber each other and
# can drop a recorded tranche.
_LOCK = threading.RLock()


def rotation_state_path() -> Path:
    return app_data_dir() / "rotation_state.json"


DEFAULT_STATE: dict[str, Any] = {
    "tranches_executed": 0,
    "skr_rotated": 0.0,
    "usdc_deployed_estimate": 0.0,
    "last_tranche_at": "",
    "last_sell_price_usd": 0.0,
    "rolling_low_usd": 0.0,
    "price_history": [],
    "journal": [],
}


def load_rotation_state() -> dict[str, Any]:
    path = rotation_state_path()
    with _LOCK:
        if not path.exists():
            return DEFAULT_STATE.copy()
        try:
            with path.open("r", encoding="utf-8") as handle:
                data = json.load(handle)
        except (json.JSONDecodeError, OSError):
            return DEFAULT_STATE.copy()
    merged = DEFAULT_STATE.copy()
    if isinstance(data, dict):
        merged.update(data)
    return merged


def save_rotation_state(state: dict[str, Any]) -> None:
    path = rotation_state_path()
    with _LOCK:
        _atomic_write_json(path, state)


def _atomic_write_json(path: Path, data: Any) -> None:
    """Write JSON crash-safely: full write to a temp file, then atomic rename.

    Prevents a crash or concurrent reader mid-write from leaving truncated JSON
    (which ``load_*`` would silently reset to defaults, losing all history).
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    with tmp.open("w", encoding="utf-8") as handle:
        json.dump(data, handle, indent=2)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(tmp, path)
