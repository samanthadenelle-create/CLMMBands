"""Technical-analysis band sizing for the SOL/USDC CLMM.

Sizes the liquidity band from realized volatility instead of a fixed width:
a calm market gets a tighter band (more fee capture), a volatile market gets a
wider band (fewer costly rebalances). All indicator math is pure and testable;
the only I/O is fetching historical candles.

Primary data source is CoinGecko OHLC (keyless). Birdeye is used if an API key
is configured. If no history is available the caller falls back to the fixed
``band_width_pct`` setting.
"""

from __future__ import annotations

import logging
import math
from dataclasses import dataclass, field
from typing import Any

from src.services.http_utils import create_http_session
from src.services.units import clamp_pct

logger = logging.getLogger(__name__)

COINGECKO_OHLC = "https://api.coingecko.com/api/v3/coins/solana/ohlc"
BIRDEYE_OHLCV = "https://public-api.birdeye.so/defi/ohlcv"
SOL_MINT = "So11111111111111111111111111111111111111112"


@dataclass
class Candle:
    open: float
    high: float
    low: float
    close: float


@dataclass
class RangeSuggestion:
    band_width_pct: float
    lower_price: float
    upper_price: float
    realized_vol_pct: float
    atr_pct: float
    rsi: float
    trend: str
    source: str
    rationale: str
    candles_used: int = 0
    warnings: list[str] = field(default_factory=list)


# --- pure indicator math (no I/O) --------------------------------------


def log_returns(closes: list[float]) -> list[float]:
    out: list[float] = []
    for prev, cur in zip(closes, closes[1:]):
        if prev > 0 and cur > 0:
            out.append(math.log(cur / prev))
    return out


def realized_vol_pct(closes: list[float]) -> float:
    """Standard deviation of period log-returns, expressed as a percentage."""
    rets = log_returns(closes)
    if len(rets) < 2:
        return 0.0
    mean = sum(rets) / len(rets)
    var = sum((r - mean) ** 2 for r in rets) / (len(rets) - 1)
    return math.sqrt(var) * 100.0


def atr_pct(candles: list[Candle], period: int = 14) -> float:
    """Average True Range as a percentage of the latest close."""
    if len(candles) < 2:
        return 0.0
    trs: list[float] = []
    for prev, cur in zip(candles, candles[1:]):
        tr = max(
            cur.high - cur.low,
            abs(cur.high - prev.close),
            abs(cur.low - prev.close),
        )
        trs.append(tr)
    if not trs:
        return 0.0
    window = trs[-period:] if len(trs) >= period else trs
    atr = sum(window) / len(window)
    last_close = candles[-1].close
    return (atr / last_close * 100.0) if last_close > 0 else 0.0


def rsi(closes: list[float], period: int = 14) -> float:
    """Wilder's RSI on closing prices. Returns 50 when undefined."""
    if len(closes) <= period:
        return 50.0
    gains = 0.0
    losses = 0.0
    for prev, cur in zip(closes[-period - 1 :], closes[-period:]):
        change = cur - prev
        if change >= 0:
            gains += change
        else:
            losses -= change
    avg_gain = gains / period
    avg_loss = losses / period
    if avg_loss == 0:
        return 100.0 if avg_gain > 0 else 50.0
    rs = avg_gain / avg_loss
    return 100.0 - (100.0 / (1.0 + rs))


def trend_label(closes: list[float]) -> str:
    if len(closes) < 3:
        return "flat"
    first = sum(closes[: max(1, len(closes) // 4)]) / max(1, len(closes) // 4)
    last = sum(closes[-max(1, len(closes) // 4) :]) / max(1, len(closes) // 4)
    if first <= 0:
        return "flat"
    change = (last - first) / first * 100.0
    if change > 4:
        return "up"
    if change < -4:
        return "down"
    return "flat"


def suggest_band_width(
    *,
    realized_vol: float,
    atr: float,
    multiplier: float,
    min_pct: float,
    max_pct: float,
) -> float:
    """Blend realized volatility and ATR into a total band width percentage.

    The band is centered on price, so width is symmetric. We take the larger of
    the volatility- and ATR-based estimates so the band is wide enough for the
    rougher of the two measures, then clamp to the user's bounds.
    """
    vol_based = realized_vol * multiplier
    atr_based = atr * 2.0  # ATR is a per-period move; cover both sides
    width = max(vol_based, atr_based)
    return round(max(min_pct, min(max_pct, width)), 2)


class TaRangeService:
    def __init__(self, settings: dict[str, Any] | None = None) -> None:
        self.settings = settings or {}
        self.session = create_http_session(proxy_url=str(self.settings.get("proxy_url", "")))

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        self.session = create_http_session(proxy_url=str(self.settings.get("proxy_url", "")))

    def suggest(self, price: float) -> RangeSuggestion | None:
        lookback = int(self.settings.get("ta_lookback_days", 14) or 14)
        multiplier = float(self.settings.get("ta_vol_multiplier", 2.0) or 2.0)
        min_pct = float(self.settings.get("ta_band_min_pct", 6.0) or 6.0)
        max_pct = float(self.settings.get("ta_band_max_pct", 30.0) or 30.0)
        if bool(int(self.settings.get("orca_tight_bands", 0) or 0)):
            min_pct = min(min_pct, 4.0)
            max_pct = min(max_pct, 8.0)
        min_pct = max(min_pct, 3.0)

        candles, source, warnings = self._fetch_candles(lookback)
        if len(candles) < 5 or price <= 0:
            return None

        closes = [c.close for c in candles]
        vol = realized_vol_pct(closes)
        atr = atr_pct(candles)
        momentum = rsi(closes)
        trend = trend_label(closes)
        width = suggest_band_width(
            realized_vol=vol, atr=atr, multiplier=multiplier, min_pct=min_pct, max_pct=max_pct
        )

        # Lightly skew the band in the direction of the trend so a trending
        # market keeps price in range longer (asymmetric placement).
        half = width / 2.0
        skew = 0.0
        if trend == "up":
            skew = min(half * 0.25, 2.0)
        elif trend == "down":
            skew = -min(half * 0.25, 2.0)
        lower = price * (1 - (half - skew) / 100.0)
        upper = price * (1 + (half + skew) / 100.0)

        rationale = (
            f"{lookback}d realized vol {vol:.1f}%, ATR {atr:.1f}%, RSI {momentum:.0f} "
            f"({trend} trend). Suggested width {width:.1f}% "
            f"(= max of {multiplier:.1f}× vol and 2× ATR, clamped {min_pct:.0f}–{max_pct:.0f}%)."
        )
        return RangeSuggestion(
            band_width_pct=width,
            lower_price=lower,
            upper_price=upper,
            realized_vol_pct=round(vol, 2),
            atr_pct=round(atr, 2),
            rsi=round(momentum, 1),
            trend=trend,
            source=source,
            rationale=rationale,
            candles_used=len(candles),
            warnings=warnings,
        )

    def _fetch_candles(self, lookback_days: int) -> tuple[list[Candle], str, list[str]]:
        warnings: list[str] = []
        birdeye_key = str(self.settings.get("birdeye_api_key", "")).strip()
        if birdeye_key:
            try:
                candles = self._fetch_birdeye(lookback_days, birdeye_key)
                if candles:
                    return candles, "Birdeye OHLCV", warnings
            except Exception as exc:  # noqa: BLE001
                warnings.append(f"Birdeye OHLCV failed: {exc}")
        try:
            candles = self._fetch_coingecko(lookback_days)
            if candles:
                return candles, "CoinGecko OHLC", warnings
        except Exception as exc:  # noqa: BLE001
            warnings.append(f"CoinGecko OHLC failed: {exc}")
        return [], "none", warnings

    def _fetch_coingecko(self, lookback_days: int) -> list[Candle]:
        days = max(1, min(lookback_days, 30))
        resp = self.session.get(
            COINGECKO_OHLC, params={"vs_currency": "usd", "days": days}, timeout=20
        )
        resp.raise_for_status()
        rows = resp.json()
        candles: list[Candle] = []
        if isinstance(rows, list):
            for row in rows:
                if isinstance(row, (list, tuple)) and len(row) >= 5:
                    candles.append(
                        Candle(open=float(row[1]), high=float(row[2]), low=float(row[3]), close=float(row[4]))
                    )
        return candles

    def _fetch_birdeye(self, lookback_days: int, api_key: str) -> list[Candle]:
        import time as _time

        now = int(_time.time())
        start = now - lookback_days * 86400
        resp = self.session.get(
            BIRDEYE_OHLCV,
            params={
                "address": SOL_MINT,
                "type": "1H",
                "time_from": start,
                "time_to": now,
            },
            headers={"X-API-KEY": api_key, "x-chain": "solana"},
            timeout=20,
        )
        resp.raise_for_status()
        payload = resp.json()
        items = (payload.get("data") or {}).get("items") if isinstance(payload, dict) else None
        candles: list[Candle] = []
        if isinstance(items, list):
            for item in items:
                if not isinstance(item, dict):
                    continue
                candles.append(
                    Candle(
                        open=float(item.get("o") or 0),
                        high=float(item.get("h") or 0),
                        low=float(item.get("l") or 0),
                        close=float(item.get("c") or 0),
                    )
                )
        return [c for c in candles if c.close > 0]
