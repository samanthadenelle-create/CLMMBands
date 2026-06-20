from __future__ import annotations

import logging
from typing import Any

import requests

from src.services.http_utils import apply_session_settings, create_http_session

logger = logging.getLogger(__name__)

TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"


class SolanaClient:
    def __init__(self, rpc_url: str, proxy_url: str = "") -> None:
        self.rpc_url = rpc_url.rstrip("/")
        self.proxy_url = proxy_url.strip()
        self.session = create_http_session(proxy_url=self.proxy_url)

    def refresh_session(self, proxy_url: str = "") -> None:
        self.proxy_url = proxy_url.strip()
        apply_session_settings(self.session, proxy_url=self.proxy_url)

    def _rpc(self, method: str, params: list[Any]) -> Any:
        payload = {"jsonrpc": "2.0", "id": 1, "method": method, "params": params}
        response = self.session.post(self.rpc_url, json=payload, timeout=60)
        response.raise_for_status()
        data = response.json()
        if "error" in data:
            raise RuntimeError(data["error"])
        return data["result"]

    def get_wallet_token_balances(self, wallet: str) -> dict[str, float]:
        result = self._rpc(
            "getTokenAccountsByOwner",
            [
                wallet,
                {"programId": TOKEN_PROGRAM},
                {"encoding": "jsonParsed"},
            ],
        )
        balances: dict[str, float] = {}
        for account in result.get("value", []):
            info = account["account"]["data"]["parsed"]["info"]
            mint = info["mint"]
            amount = info["tokenAmount"]
            ui_amount = amount.get("uiAmount")
            if ui_amount is None:
                raw_amount = float(amount.get("amount", 0))
                decimals = int(amount.get("decimals", 0))
                ui_amount = raw_amount / (10**decimals) if decimals else raw_amount
            balances[mint] = float(ui_amount or 0.0)
        return balances

    def get_token_balance(self, wallet: str, mint: str) -> float:
        result = self._rpc(
            "getTokenAccountsByOwner",
            [wallet, {"mint": mint}, {"encoding": "jsonParsed"}],
        )
        total = 0.0
        for account in result.get("value", []):
            info = account["account"]["data"]["parsed"]["info"]
            amount = info["tokenAmount"]
            ui_amount = amount.get("uiAmount")
            if ui_amount is None:
                raw_amount = float(amount.get("amount", 0))
                decimals = int(amount.get("decimals", 0))
                ui_amount = raw_amount / (10**decimals) if decimals else raw_amount
            total += float(ui_amount or 0.0)
        return total