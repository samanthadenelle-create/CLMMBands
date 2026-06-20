"""Unit tests for pure logic: unit conversions and TA band sizing.

Run: python -m pytest tests/ -q   (or python tests/test_logic.py)
These cover the subtle math that drives band width and sell signals — the
places the review flagged fraction-vs-percent bugs.
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from src.services import units
from src.services.ta_range_service import (
    Candle,
    atr_pct,
    realized_vol_pct,
    rsi,
    suggest_band_width,
    trend_label,
)
from src.services.tx_receipt import parse_settlement


def approx(a: float, b: float, tol: float = 1e-6) -> bool:
    return abs(a - b) < tol


def test_fraction_to_pct():
    assert approx(units.fraction_to_pct(0.12), 12.0)
    assert approx(units.fraction_to_pct(0.001), 0.1)
    assert approx(units.fraction_to_pct(6.0), 600.0)  # 600% APR stays 600, not 6
    assert approx(units.fraction_to_pct("0.05"), 5.0)
    assert approx(units.fraction_to_pct(None), 0.0)


def test_already_pct_and_bps():
    assert approx(units.already_pct(0.5), 0.5)
    assert approx(units.bps_to_pct(50), 0.5)
    assert approx(units.bps_to_pct(10_000), 100.0)


def test_clamp_pct():
    assert approx(units.clamp_pct(50), 50)
    assert approx(units.clamp_pct(99999), 10_000)
    assert approx(units.clamp_pct(-500), -100)


def test_realized_vol_zero_for_flat():
    assert approx(realized_vol_pct([100, 100, 100, 100]), 0.0)


def test_realized_vol_positive_for_moves():
    vol = realized_vol_pct([100, 102, 99, 103, 101])
    assert vol > 0


def test_atr_pct_basic():
    candles = [
        Candle(100, 105, 95, 100),
        Candle(100, 110, 98, 104),
        Candle(104, 108, 100, 102),
    ]
    val = atr_pct(candles, period=14)
    assert val > 0
    # ATR is a fraction of last close (~102), true ranges ~10-12 → ~10%
    assert 5 < val < 20


def test_rsi_bounds_and_all_gains():
    closes = [float(x) for x in range(1, 30)]  # strictly increasing
    assert approx(rsi(closes), 100.0)
    closes_down = [float(x) for x in range(30, 1, -1)]
    assert rsi(closes_down) < 5


def test_rsi_undefined_returns_50():
    assert approx(rsi([1, 2, 3]), 50.0)


def test_trend_label():
    assert trend_label([10, 11, 12, 13, 14, 15, 16, 17]) == "up"
    assert trend_label([17, 16, 15, 14, 13, 12, 11, 10]) == "down"
    assert trend_label([10, 10.1, 9.9, 10, 10.05, 9.95, 10]) == "flat"


def test_suggest_band_width_clamps():
    # Tiny vol → clamped to min
    w = suggest_band_width(realized_vol=0.1, atr=0.1, multiplier=2.0, min_pct=6, max_pct=30)
    assert approx(w, 6.0)
    # Huge vol → clamped to max
    w = suggest_band_width(realized_vol=50, atr=50, multiplier=2.0, min_pct=6, max_pct=30)
    assert approx(w, 30.0)
    # Mid vol → scaled by multiplier (8 * 2 = 16, vs atr 2*2=4 → max 16)
    w = suggest_band_width(realized_vol=8, atr=2, multiplier=2.0, min_pct=6, max_pct=30)
    assert approx(w, 16.0)


def test_parse_settlement_fee_and_token_delta():
    owner = "OWNER_PUBKEY"
    usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    tx = {
        "meta": {
            "fee": 5000,  # lamports
            "preBalances": [1_000_000_000, 0],
            "postBalances": [994_995_000, 0],  # -5000 fee -5,000,000 swapped out
            "preTokenBalances": [
                {"owner": owner, "mint": usdc, "uiTokenAmount": {"uiAmount": 10.0}}
            ],
            "postTokenBalances": [
                {"owner": owner, "mint": usdc, "uiTokenAmount": {"uiAmount": 41.0}}
            ],
        },
        "transaction": {"message": {"accountKeys": [owner, "OTHER"]}},
    }
    s = parse_settlement(tx, owner, "sig123")
    assert s.found
    assert approx(s.fee_sol, 0.000005)
    assert approx(s.token_deltas[usdc], 31.0)  # received 31 USDC
    assert s.sol_delta < 0  # SOL left the wallet


def test_parse_settlement_empty():
    s = parse_settlement({}, "OWNER")
    assert not s.found
    assert s.fee_sol == 0.0
    assert s.token_deltas == {}


def _run_all() -> int:
    fns = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    failed = 0
    for fn in fns:
        try:
            fn()
            print(f"PASS {fn.__name__}")
        except AssertionError as exc:
            failed += 1
            print(f"FAIL {fn.__name__}: {exc}")
        except Exception as exc:  # noqa: BLE001
            failed += 1
            print(f"ERROR {fn.__name__}: {exc!r}")
    print(f"\n{len(fns) - failed}/{len(fns)} passed")
    return failed


if __name__ == "__main__":
    sys.exit(1 if _run_all() else 0)
