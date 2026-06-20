from __future__ import annotations

import json
import os
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from src.config_store import app_data_dir

STATE_PATH = app_data_dir() / "orca_auto_state.json"

# Auto-rebalance can fire from a timer while a manual refresh reads this file.
_LOCK = threading.RLock()

# Keep the rebalance cost ledger bounded so the state file never grows without
# limit during long unattended runs.
MAX_LEDGER_ROWS = 250


def load_orca_auto_state() -> dict[str, Any]:
    with _LOCK:
        if not STATE_PATH.exists():
            return {}
        try:
            with STATE_PATH.open("r", encoding="utf-8") as handle:
                data = json.load(handle)
            return data if isinstance(data, dict) else {}
        except (json.JSONDecodeError, OSError):
            return {}


def save_orca_auto_state(state: dict[str, Any]) -> None:
    with _LOCK:
        STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = STATE_PATH.with_suffix(STATE_PATH.suffix + ".tmp")
        with tmp.open("w", encoding="utf-8") as handle:
            json.dump(state, handle, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, STATE_PATH)


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


def record_auto_action(*, action: str, signature: str = "", detail: str = "") -> None:
    with _LOCK:
        state = load_orca_auto_state()
        state["last_action"] = action
        state["last_signature"] = signature
        state["last_detail"] = detail
        state["last_at"] = _now()
        if action.startswith("rebalance") or action.startswith("create"):
            state["last_rebalance_at"] = state["last_at"]
        save_orca_auto_state(state)


def record_rebalance_cost(
    *,
    kind: str,
    swap_fee_usd: float = 0.0,
    slippage_usd: float = 0.0,
    gas_usd: float = 0.0,
    fees_harvested_usd: float = 0.0,
    notional_usd: float = 0.0,
    detail: str = "",
    signature: str = "",
) -> dict[str, Any]:
    """Append a structured cost row for one rebalance/create event.

    ``cost_usd`` is what the action cost you (swap fee + slippage + gas). Fees
    harvested on a close are tracked separately so the dashboard can show the
    net of "money lost to rebalancing" vs "fees earned".
    """
    cost_usd = round(float(swap_fee_usd) + float(slippage_usd) + float(gas_usd), 6)
    row = {
        "at": _now(),
        "kind": kind,
        "swap_fee_usd": round(float(swap_fee_usd), 6),
        "slippage_usd": round(float(slippage_usd), 6),
        "gas_usd": round(float(gas_usd), 6),
        "cost_usd": cost_usd,
        "fees_harvested_usd": round(float(fees_harvested_usd), 6),
        "notional_usd": round(float(notional_usd), 2),
        "detail": detail,
        "signature": signature,
    }
    with _LOCK:
        state = load_orca_auto_state()
        ledger = state.get("rebalance_ledger", [])
        if not isinstance(ledger, list):
            ledger = []
        ledger.append(row)
        state["rebalance_ledger"] = ledger[-MAX_LEDGER_ROWS:]
        state["rebalance_count"] = int(state.get("rebalance_count", 0)) + 1
        state["total_rebalance_cost_usd"] = round(
            float(state.get("total_rebalance_cost_usd", 0.0)) + cost_usd, 6
        )
        state["total_rebalance_fees_usd"] = round(
            float(state.get("total_rebalance_fees_usd", 0.0)) + float(fees_harvested_usd), 6
        )
        save_orca_auto_state(state)
    return row


def rebalance_cost_summary() -> dict[str, Any]:
    """Aggregate totals for the dashboard cost panel."""
    state = load_orca_auto_state()
    ledger = state.get("rebalance_ledger", [])
    if not isinstance(ledger, list):
        ledger = []
    total_cost = float(state.get("total_rebalance_cost_usd", 0.0))
    total_fees = float(state.get("total_rebalance_fees_usd", 0.0))
    return {
        "count": int(state.get("rebalance_count", len(ledger))),
        "total_cost_usd": round(total_cost, 4),
        "total_fees_usd": round(total_fees, 4),
        "net_usd": round(total_fees - total_cost, 4),
        "recent": list(reversed(ledger[-15:])),
    }
