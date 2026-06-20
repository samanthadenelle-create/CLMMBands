from __future__ import annotations

import logging
from typing import Any

import requests

from src.cache import TTLCache
from src.services.http_utils import (
    apply_session_settings,
    create_http_session,
    format_api_error,
    test_kamino_reachable,
)

logger = logging.getLogger(__name__)

KAMINO_BASE = "https://api.kamino.finance"
ENV = "mainnet-beta"


class KaminoClient:
    def __init__(
        self,
        api_key: str = "",
        proxy_url: str = "",
        cache_ttl: float = 120.0,
    ) -> None:
        self.api_key = api_key.strip()
        self.proxy_url = proxy_url.strip()
        self.cache = TTLCache(cache_ttl)
        self.session = create_http_session(self.api_key, self.proxy_url)

    def refresh_session(self, api_key: str = "", proxy_url: str = "") -> None:
        self.api_key = api_key.strip()
        self.proxy_url = proxy_url.strip()
        apply_session_settings(self.session, self.api_key, self.proxy_url)

    def test_connection(self) -> tuple[bool, str]:
        return test_kamino_reachable(self.session)

    def _get(self, path: str, params: dict[str, Any] | None = None) -> Any:
        query = {"env": ENV}
        if params:
            query.update(params)
        try:
            response = self.session.get(f"{KAMINO_BASE}{path}", params=query, timeout=45)
            response.raise_for_status()
            return response.json()
        except requests.RequestException as exc:
            raise RuntimeError(format_api_error(exc, service="Kamino", vpn_hint=True)) from exc

    def list_strategies(self, status: str = "LIVE") -> list[dict[str, Any]]:
        cache_key = f"strategies:{status}"
        return self.cache.get_or_fetch(
            cache_key,
            lambda: self._get("/strategies", {"status": status}),
        )

    def strategy_metrics(self, strategy_address: str) -> dict[str, Any]:
        cache_key = f"metrics:{strategy_address}"
        return self.cache.get_or_fetch(
            cache_key,
            lambda: self._get(f"/strategies/{strategy_address}/metrics"),
        )

    def user_pnl(self, strategy_address: str, wallet: str) -> dict[str, Any] | None:
        try:
            return self._get(
                f"/v2/strategies/{strategy_address}/shareholders/{wallet}/pnl"
            )
        except RuntimeError as exc:
            if "HTTP 404" in str(exc):
                return None
            raise

    def user_fees_and_rewards(
        self, strategy_address: str, wallet: str
    ) -> dict[str, Any] | None:
        try:
            return self._get(
                f"/strategies/{strategy_address}/shareholders/{wallet}/fees-and-rewards"
            )
        except RuntimeError as exc:
            if "HTTP 404" in str(exc):
                return None
            raise

    def range_history(self, strategy_address: str, period: str = "7d") -> list[dict[str, Any]]:
        cache_key = f"ranges:{strategy_address}:{period}"
        return self.cache.get_or_fetch(
            cache_key,
            lambda: self._get(
                f"/strategies/{strategy_address}/ranges/history",
                {"period": period},
            ),
        )

    def strategy_history(
        self,
        strategy_address: str,
        start: str,
        end: str,
        frequency: str = "hour",
    ) -> list[dict[str, Any]]:
        return self._get(
            f"/v2/strategies/{strategy_address}/history",
            {"start": start, "end": end, "frequency": frequency},
        )

    def user_transactions(self, wallet: str) -> list[dict[str, Any]]:
        data = self._get(f"/v2/shareholders/{wallet}/transactions")
        if isinstance(data, list):
            return data
        return data.get("transactions", [])

    @staticmethod
    def in_range_from_history(history: list[dict[str, Any]]) -> float:
        if not history:
            return 0.0
        in_range_count = 0
        for point in history:
            price = _safe_float(point.get("poolPrice") or point.get("oraclePrice"))
            lower = _safe_float(point.get("priceLower"))
            upper = _safe_float(point.get("priceUpper"))
            if price and lower and upper and lower <= price <= upper:
                in_range_count += 1
        return (in_range_count / len(history)) * 100.0


def _safe_float(value: Any) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0