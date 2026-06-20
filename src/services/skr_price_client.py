from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any

import requests

from src.data_sources import is_source_enabled
from src.services.http_utils import apply_session_settings, create_http_session, format_api_error

logger = logging.getLogger(__name__)

SKR_MINT_DEFAULT = "SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3"


@dataclass
class SkrPricePoint:
    source: str
    price_usd: float
    change_24h_pct: float | None = None
    liquidity_usd: float | None = None
    volume_24h_usd: float | None = None


@dataclass
class SkrPriceSnapshot:
    mint: str
    prices: list[SkrPricePoint] = field(default_factory=list)
    consensus_usd: float = 0.0
    fetched_at: str = ""
    errors: list[str] = field(default_factory=list)


class SkrPriceClient:
    def __init__(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        proxy = settings.get("proxy_url", "")
        self.session = create_http_session(
            api_key=settings.get("kamino_api_key", ""),
            proxy_url=proxy,
        )

    def refresh_session(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        apply_session_settings(
            self.session,
            api_key=settings.get("kamino_api_key", ""),
            proxy_url=settings.get("proxy_url", ""),
        )

    def fetch_snapshot(self, mint: str | None = None) -> SkrPriceSnapshot:
        from datetime import datetime, timezone

        mint = mint or self.settings.get("skr_mint", SKR_MINT_DEFAULT)
        snapshot = SkrPriceSnapshot(mint=mint)
        if is_source_enabled(self.settings, "dexscreener"):
            snapshot.prices.extend(self._fetch_dexscreener(mint, snapshot.errors))
        else:
            snapshot.errors.append("DexScreener: disabled in Settings")

        if is_source_enabled(self.settings, "jupiter"):
            snapshot.prices.extend(self._fetch_jupiter(mint, snapshot.errors))
        else:
            snapshot.errors.append("Jupiter: disabled in Settings")

        if is_source_enabled(self.settings, "kamino_api"):
            snapshot.prices.extend(self._fetch_kamino(mint, snapshot.errors))
        else:
            snapshot.errors.append("Kamino: disabled in Settings")

        if (
            is_source_enabled(self.settings, "birdeye")
            and self.settings.get("birdeye_api_key", "").strip()
        ):
            point = self._fetch_birdeye(mint)
            if point:
                snapshot.prices.append(point)
        elif not is_source_enabled(self.settings, "birdeye"):
            snapshot.errors.append("Birdeye: disabled in Settings")
        valid = [point.price_usd for point in snapshot.prices if point.price_usd > 0]
        snapshot.consensus_usd = sum(valid) / len(valid) if valid else 0.0
        snapshot.fetched_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        return snapshot

    def _fetch_dexscreener(self, mint: str, errors: list[str]) -> list[SkrPricePoint]:
        try:
            response = self.session.get(
                f"https://api.dexscreener.com/latest/dex/tokens/{mint}",
                timeout=20,
            )
            response.raise_for_status()
            pairs = response.json().get("pairs") or []
            if not pairs:
                return []
            best = max(
                pairs,
                key=lambda item: float((item.get("liquidity") or {}).get("usd") or 0),
            )
            return [
                SkrPricePoint(
                    source="DexScreener",
                    price_usd=float(best.get("priceUsd") or 0),
                    change_24h_pct=float((best.get("priceChange") or {}).get("h24") or 0),
                    liquidity_usd=float((best.get("liquidity") or {}).get("usd") or 0),
                    volume_24h_usd=float((best.get("volume") or {}).get("h24") or 0),
                )
            ]
        except Exception as exc:
            errors.append(f"DexScreener: {exc}")
            return []

    def _fetch_jupiter(self, mint: str, errors: list[str]) -> list[SkrPricePoint]:
        try:
            response = self.session.get(
                "https://lite-api.jup.ag/price/v3",
                params={"ids": mint},
                timeout=20,
            )
            response.raise_for_status()
            payload = response.json().get(mint, {})
            return [
                SkrPricePoint(
                    source="Jupiter",
                    price_usd=float(payload.get("usdPrice") or 0),
                    change_24h_pct=float(payload.get("priceChange24h") or 0),
                    liquidity_usd=float(payload.get("liquidity") or 0),
                )
            ]
        except Exception as exc:
            errors.append(f"Jupiter: {exc}")
            return []

    def _fetch_kamino(self, mint: str, errors: list[str]) -> list[SkrPricePoint]:
        try:
            response = self.session.get(
                "https://api.kamino.finance/kswap/batch-token-prices",
                params={"tokens": [mint]},
                timeout=20,
            )
            response.raise_for_status()
            data = response.json().get("data", {}).get(mint, {})
            return [
                SkrPricePoint(
                    source="Kamino",
                    price_usd=float(data.get("usdPrice") or data.get("price") or 0),
                    change_24h_pct=float(data.get("priceChange24h") or 0),
                )
            ]
        except Exception as exc:
            errors.append(f"Kamino: {format_api_error(exc, 'Kamino', vpn_hint=True)}")
            return []

    def _fetch_birdeye(self, mint: str) -> SkrPricePoint | None:
        try:
            response = self.session.get(
                "https://public-api.birdeye.so/defi/price",
                params={"address": mint},
                headers={"X-API-KEY": self.settings.get("birdeye_api_key", "").strip()},
                timeout=20,
            )
            response.raise_for_status()
            value = float(response.json().get("data", {}).get("value") or 0)
            if value <= 0:
                return None
            return SkrPricePoint(source="Birdeye", price_usd=value)
        except Exception as exc:
            logger.warning("Birdeye price failed: %s", exc)
            return None