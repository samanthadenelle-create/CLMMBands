"""Unit tests for hot-wallet fund/withdraw amount parsing."""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from src.services.wallet_transfer_service import (
    format_token_amount,
    max_withdrawable_sol_lamports,
    max_withdrawable_usdc_micro,
    parse_transfer_amount,
    resolve_transfer_amount,
)


def test_parse_sol_amount():
    assert parse_transfer_amount("0.1", asset="SOL") == 100_000_000
    assert parse_transfer_amount("1", asset="sol") == 1_000_000_000


def test_parse_usdc_amount():
    assert parse_transfer_amount("12.5", asset="USDC") == 12_500_000
    assert parse_transfer_amount("0.01", asset="usdc") == 10_000


def test_max_withdrawable_sol_reserves_fees():
    assert max_withdrawable_sol_lamports(50_000_000) == 40_000_000
    assert max_withdrawable_sol_lamports(5_000_000) == 0


def test_max_withdrawable_usdc():
    assert max_withdrawable_usdc_micro(1_500_000) == 1_500_000
    assert max_withdrawable_usdc_micro(0) == 0


def test_resolve_transfer_amount_max_withdraw():
    amount = resolve_transfer_amount(
        "max",
        asset="SOL",
        balance_lamports=100_000_000,
        balance_usdc_micro=0,
        direction="withdraw",
    )
    assert amount == 90_000_000


def test_format_token_amount():
    assert format_token_amount("SOL", 150_000_000) == "0.15"
    assert format_token_amount("USDC", 1_250_000) == "1.25"


if __name__ == "__main__":
    test_parse_sol_amount()
    test_parse_usdc_amount()
    test_max_withdrawable_sol_reserves_fees()
    test_max_withdrawable_usdc()
    test_resolve_transfer_amount_max_withdraw()
    test_format_token_amount()
    print("wallet transfer tests passed")