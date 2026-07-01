from __future__ import annotations

from typing import Any

DATA_SOURCES: dict[str, dict[str, Any]] = {
    "kamino_api": {
        "label": "Kamino API",
        "vpn_required": True,
        "description": "Optional Kamino pool positions (Overview kamino/both modes)",
    },
    "kamino_kswap": {
        "label": "Kamino KSwap",
        "vpn_required": True,
        "description": "Swap routing only (not LP pools)",
    },
    "jupiter": {
        "label": "Jupiter",
        "vpn_required": False,
        "description": "Swap quotes and SKR prices",
    },
    "raydium": {
        "label": "Raydium",
        "vpn_required": False,
        "description": "Direct Raydium swap quotes",
    },
    "dexscreener": {
        "label": "DexScreener",
        "vpn_required": False,
        "description": "SKR price from DEX pairs",
    },
    "birdeye": {
        "label": "Birdeye",
        "vpn_required": False,
        "description": "Optional SKR price (API key)",
    },
    "solana_rpc": {
        "label": "Solana RPC",
        "vpn_required": False,
        "description": "On-chain wallet token balances",
    },
    "orca_api": {
        "label": "Orca API",
        "vpn_required": False,
        "description": "SOL/USDC pool data and Orca LP positions",
    },
    "solana_mobile_stake": {
        "label": "Solana Mobile Stake API",
        "vpn_required": False,
        "description": "SKR Guardian staking balance, APY, and reward history",
    },
}

DEFAULT_ENABLED_SOURCES: dict[str, bool] = {key: True for key in DATA_SOURCES}


def default_enabled_sources() -> dict[str, bool]:
    return DEFAULT_ENABLED_SOURCES.copy()


def merge_enabled_sources(settings: dict[str, Any]) -> dict[str, bool]:
    merged = default_enabled_sources()
    stored = settings.get("enabled_sources")
    if isinstance(stored, dict):
        for key in DATA_SOURCES:
            if key in stored:
                merged[key] = bool(stored[key])
    return merged


def is_source_enabled(settings: dict[str, Any], source_id: str) -> bool:
    if source_id not in DATA_SOURCES:
        return True
    return merge_enabled_sources(settings).get(source_id, True)


def enabled_source_labels(settings: dict[str, Any]) -> list[str]:
    enabled = merge_enabled_sources(settings)
    return [DATA_SOURCES[key]["label"] for key in DATA_SOURCES if enabled.get(key)]


def vpn_only_source_ids() -> list[str]:
    return [key for key, meta in DATA_SOURCES.items() if meta.get("vpn_required")]