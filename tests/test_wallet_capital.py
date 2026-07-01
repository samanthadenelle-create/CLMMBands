"""Tests for wallet capital overview helpers."""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from src.services.wallet_capital_service import CapitalOverview, WalletCapitalRow


def test_hot_wallet_utilization():
    row = WalletCapitalRow(
        wallet="hot",
        role="hot",
        label="Hot",
        sol=0.5,
        usdc=50.0,
        lp_deployed_usd=450.0,
        sol_price_usd=100.0,
    )
    assert row.wallet_liquid_usd() == 100.0
    assert row.idle_usd() == 100.0
    assert abs(row.utilization_pct() - 81.818181) < 0.01


def test_capital_hint_detects_usdc_after_skr_sale():
    overview = CapitalOverview(
        main=WalletCapitalRow(
            wallet="main",
            role="main",
            label="Main",
            usdc=200.0,
            skr_liquid=50.0,
        ),
        hot=WalletCapitalRow(
            wallet="hot",
            role="hot",
            label="Hot",
            usdc=10.0,
            lp_deployed_usd=400.0,
        ),
    )
    hint = overview.capital_hint()
    assert "USDC" in hint
    assert "SKR may have been sold" in hint


if __name__ == "__main__":
    test_hot_wallet_utilization()
    test_capital_hint_detects_usdc_after_skr_sale()
    print("wallet capital tests passed")