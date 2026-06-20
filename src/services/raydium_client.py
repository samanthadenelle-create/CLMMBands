from __future__ import annotations

import logging
from typing import Any

import requests

from src.services.http_utils import apply_session_settings, create_http_session, format_api_error

logger = logging.getLogger(__name__)

RAYDIUM_SWAP_BASE = "https://transaction-v1.raydium.io/compute/swap-base-in"


class RaydiumClient:
    def __init__(self, proxy_url: str = "") -> None:
        self.proxy_url = proxy_url.strip()
        self.session = create_http_session(proxy_url=self.proxy_url)

    def refresh_session(self, proxy_url: str = "") -> None:
        self.proxy_url = proxy_url.strip()
        apply_session_settings(self.session, proxy_url=self.proxy_url)

    def get_quote(
        self,
        input_mint: str,
        output_mint: str,
        amount: str,
        slippage_bps: int = 50,
    ) -> dict[str, Any]:
        params = {
            "inputMint": input_mint,
            "outputMint": output_mint,
            "amount": amount,
            "slippageBps": slippage_bps,
            "txVersion": "V0",
        }
        try:
            response = self.session.get(RAYDIUM_SWAP_BASE, params=params, timeout=45)
            response.raise_for_status()
            payload = response.json()
            if not payload.get("success"):
                raise RuntimeError(payload.get("message", "Raydium quote failed"))
            return payload.get("data", {})
        except requests.RequestException as exc:
            raise RuntimeError(format_api_error(exc, service="Raydium")) from exc