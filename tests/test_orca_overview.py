"""Unit tests for Orca-first overview helpers."""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from src.services.orca_band_service import OrcaBandService


def test_extract_position_rows_nested():
    payload = {
        "data": {
            "positions": [
                {
                    "address": "pos1",
                    "whirlpoolAddress": "pool1",
                    "priceLower": 70,
                    "priceUpper": 80,
                    "valueUsdc": 500,
                }
            ]
        }
    }
    rows = OrcaBandService._extract_position_rows(payload)
    assert len(rows) == 1
    assert rows[0]["address"] == "pos1"


def test_pool_price_history():
    pool = {"priceHistory7d": ["70.5", 71.2, 72.0]}
    history = OrcaBandService._pool_price_history(pool)
    assert history == [70.5, 71.2, 72.0]


def test_pool_yield_aprs_annualizes():
    pool = {
        "stats": {
            "24h": {"yieldOverTvl": 0.01},
            "7d": {"yieldOverTvl": 0.07},
        }
    }
    apr_24h, apr_7d = OrcaBandService._pool_yield_aprs(pool)
    assert abs(apr_24h - 365.0) < 0.01
    assert abs(apr_7d - 365.0) < 0.01


if __name__ == "__main__":
    test_extract_position_rows_nested()
    test_pool_price_history()
    test_pool_yield_aprs_annualizes()
    print("orca overview tests passed")