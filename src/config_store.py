from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

from src.data_sources import default_enabled_sources


DEFAULT_SETTINGS: dict[str, Any] = {
    "wallet": "",
    "reown_project_id": "",
    "wallet_name": "",
    "band_width_pct": 10.0,
    "rebalance_edge_pct": 5.0,
    "jupiter_slippage_bps": 50,
    "preferred_strategy_types": ["PEGGED", "STABLE", "NON_PEGGED"],
    "auto_refresh_seconds": 300,
    "kamino_api_key": "",
    "jupiter_api_key": "",
    "birdeye_api_key": "",
    "rpc_url": "https://rpc.ankr.com/solana",
    "theme": "dark",
    "estimate_rebalance_cost_usd": 0.15,
    "estimate_swap_cost_usd": 0.05,
    "proxy_url": "",
    "swap_router_types": "jupiter,raydium,dflow,metis,titan,openOcean,autobahn",
    "swap_compare_mode": "best_output",
    "skr_mint": "SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3",
    "skr_balance": 1140000,
    "skr_staked": 0,
    "skr_staking_apy_pct": 16.4,
    "risk_profile": "conservative",
    "ai_provider": "off",
    "ai_api_key": "",
    "ai_base_url": "",
    "ai_model": "",
    "rotation_enabled": 1,
    "rotation_pilot_mode": 1,
    "rotation_pilot_usd": 500,
    "rotation_tranche_pct": 5,
    "rotation_min_hours_between": 48,
    "rotation_min_recovery_pct": 2.0,
    "rotation_pause_below_usd": 0.0075,
    "rotation_take_profit_usd": 0.0095,
    "rotation_monitor_seconds": 300,
    "target_kamino_strategy": "",
    "orca_sol_usdc_pool": "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
    "orca_sol_deposit": 0,
    "orca_hot_wallet_pubkey": "",

    "orca_auto_rebalance_enabled": 0,
    "orca_auto_rebalance_seconds": 300,
    "orca_auto_min_hours_between": 1,
    "orca_auto_bypass_cooldown": 0,
    "orca_tight_bands": 0,
    "orca_tight_edge_pct": 2.0,
    # Fund-safety guardrails for unattended auto-rebalance.
    "orca_auto_live": 0,  # start in dry-run; flip to 1 once you've watched a few nights
    "max_auto_trade_usd": 500.0,  # hard per-action notional cap; over this, skip and log
    "broadcast_skip_preflight": 0,  # keep preflight simulation ON by default
    "orca_auto_route_best_dex": 1,  # compare all DEXs and route swaps via the best quote
    "orca_monitor_all_pools": 1,  # show/close positions across all Orca pools on hot wallet
    "orca_auto_rebalance_oob_only": 1,  # auto-rebalance only out-of-range bands (not edge threshold)
    # AI / technical-analysis range sizing.
    "ta_range_enabled": 1,
    "ta_lookback_days": 14,
    "ta_band_min_pct": 6.0,
    "ta_band_max_pct": 30.0,
    "ta_vol_multiplier": 2.0,
    # SKR rotation → Orca band deployment.
    "skr_auto_deploy_to_band": 0,  # 1 = route SKR sale proceeds into the SOL/USDC band
    "skr_cost_basis_usd": 0.0,  # your average SKR buy price (from Jupiter); 0 = unknown
    "skr_min_profit_pct": 20.0,  # only auto-sell on a bounce once price is this far above cost basis
    "enabled_sources": default_enabled_sources(),
}


def app_data_dir() -> Path:
    if getattr(sys, "frozen", False):
        base = Path(os.environ.get("APPDATA", Path.home())) / "CLMMDashboard"
    else:
        base = Path(__file__).resolve().parent.parent
    base.mkdir(parents=True, exist_ok=True)
    return base


def settings_path() -> Path:
    return app_data_dir() / "settings.json"


def load_settings() -> dict[str, Any]:
    path = settings_path()
    if not path.exists():
        return DEFAULT_SETTINGS.copy()
    try:
        with path.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (json.JSONDecodeError, OSError):
        return DEFAULT_SETTINGS.copy()
    merged = DEFAULT_SETTINGS.copy()
    merged.update(data)
    if isinstance(data.get("enabled_sources"), dict):
        sources = default_enabled_sources()
        sources.update({k: bool(v) for k, v in data["enabled_sources"].items() if k in sources})
        merged["enabled_sources"] = sources
    return merged


def save_settings(settings: dict[str, Any]) -> None:
    path = settings_path()
    with path.open("w", encoding="utf-8") as handle:
        json.dump(settings, handle, indent=2)