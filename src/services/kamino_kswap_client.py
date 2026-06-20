from __future__ import annotations

import logging
from typing import Any

import requests

from src.services.http_utils import apply_session_settings, create_http_session, format_api_error

logger = logging.getLogger(__name__)

KSWAP_BASE = "https://api.kamino.finance/kswap"

DEFAULT_ROUTER_TYPES = [
    "jupiter",
    "raydium",
    "dflow",
    "metis",
    "titan",
    "openOcean",
    "autobahn",
]

ROUTER_LABELS: dict[str, str] = {
    "jupiter": "Jupiter",
    "metis": "Jupiter Metis",
    "jupiterU": "Jupiter Ultra",
    "jupiterZ": "Jupiter RFQ",
    "raydium": "Raydium",
    "dflow": "DFlow",
    "titan": "Titan",
    "openOcean": "OpenOcean",
    "autobahn": "Autobahn",
    "okx": "OKX",
    "per": "Pyth Express",
    "hashflow": "Hashflow",
    "kinetic": "Kinetic",
    "zeroEx": "0x",
    "lifi": "LiFi",
    "spur": "Spur",
    "clover": "Kamino Clover",
}


class KaminoKswapClient:
    def __init__(self, api_key: str = "", proxy_url: str = "") -> None:
        self.api_key = api_key.strip()
        self.proxy_url = proxy_url.strip()
        self.session = create_http_session(self.api_key, self.proxy_url)

    def refresh_session(self, api_key: str = "", proxy_url: str = "") -> None:
        self.api_key = api_key.strip()
        self.proxy_url = proxy_url.strip()
        apply_session_settings(self.session, self.api_key, self.proxy_url)

    def get_all_quotes(
        self,
        input_mint: str,
        output_mint: str,
        amount: str,
        slippage_bps: int = 50,
        router_types: list[str] | None = None,
    ) -> list[dict[str, Any]]:
        routers = router_types or DEFAULT_ROUTER_TYPES
        params = {
            "tokenIn": input_mint,
            "tokenOut": output_mint,
            "amount": amount,
            "maxSlippageBps": slippage_bps,
            "swapType": "exactIn",
            "routerTypes": ",".join(routers),
        }
        try:
            response = self.session.get(f"{KSWAP_BASE}/all-quotes", params=params, timeout=45)
            response.raise_for_status()
            payload = response.json()
            return payload.get("data", [])
        except requests.RequestException as exc:
            raise RuntimeError(format_api_error(exc, service="Kamino KSwap", vpn_hint=True)) from exc

    def get_best_route(
        self,
        input_mint: str,
        output_mint: str,
        amount: str,
        slippage_bps: int = 50,
        router_types: list[str] | None = None,
        executor: str | None = None,
    ) -> dict[str, Any] | None:
        routers = router_types or DEFAULT_ROUTER_TYPES
        params: dict[str, Any] = {
            "tokenIn": input_mint,
            "tokenOut": output_mint,
            "amount": amount,
            "maxSlippageBps": slippage_bps,
            "swapType": "exactIn",
            "routerTypes": ",".join(routers),
        }
        if executor:
            params["executor"] = executor
        try:
            response = self.session.get(f"{KSWAP_BASE}/best-route", params=params, timeout=45)
            if response.status_code == 404:
                return None
            response.raise_for_status()
            return response.json().get("data")
        except requests.RequestException as exc:
            logger.warning("Kamino best-route failed: %s", exc)
            return None

    @staticmethod
    def venue_label(router_type: str) -> str:
        return ROUTER_LABELS.get(router_type, router_type)