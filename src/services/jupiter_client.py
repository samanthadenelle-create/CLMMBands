from __future__ import annotations

import logging
from typing import Any

import requests

from src.models import JupiterQuote
from src.services.http_utils import apply_session_settings, create_http_session

logger = logging.getLogger(__name__)

JUPITER_BASE = "https://api.jup.ag/swap/v2"

SOL_MINT = "So11111111111111111111111111111111111111112"
USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"


class JupiterClient:
    def __init__(self, api_key: str = "", proxy_url: str = "") -> None:
        self.api_key = api_key.strip()
        self.proxy_url = proxy_url.strip()
        self.session = create_http_session(self.api_key, self.proxy_url)

    def refresh_session(self, api_key: str = "", proxy_url: str = "") -> None:
        self.api_key = api_key.strip()
        self.proxy_url = proxy_url.strip()
        apply_session_settings(self.session, self.api_key, self.proxy_url)

    def get_quote(
        self,
        input_mint: str,
        output_mint: str,
        amount: str,
        slippage_bps: int = 50,
        taker: str | None = None,
    ) -> JupiterQuote:
        params: dict[str, Any] = {
            "inputMint": input_mint,
            "outputMint": output_mint,
            "amount": amount,
            "slippageBps": slippage_bps,
        }
        if taker:
            params["taker"] = taker
        response = self.session.get(f"{JUPITER_BASE}/order", params=params, timeout=45)
        response.raise_for_status()
        data = response.json()
        route_labels = []
        for step in data.get("routePlan", []):
            swap_info = step.get("swapInfo", {})
            label = swap_info.get("label")
            if label:
                route_labels.append(label)
        return JupiterQuote(
            input_mint=data.get("inputMint", input_mint),
            output_mint=data.get("outputMint", output_mint),
            in_amount=data.get("inAmount", amount),
            out_amount=data.get("outAmount", "0"),
            in_usd_value=data.get("inUsdValue"),
            out_usd_value=data.get("outUsdValue"),
            price_impact=float(data.get("priceImpact") or 0.0),
            slippage_bps=int(data.get("slippageBps") or slippage_bps),
            route_labels=route_labels,
            raw=data,
        )