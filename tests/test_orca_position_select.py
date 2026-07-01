"""Tests for Orca position selection and OOB auto-rebalance targeting."""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from src.services.orca_auto_rebalance_service import pick_rebalance_target
from src.services.orca_band_service import OrcaBandService, OrcaPositionView


def _pos(
    address: str,
    *,
    in_range: bool,
    edge_pct: float,
    pool_address: str = "poolA",
) -> OrcaPositionView:
    return OrcaPositionView(
        address=address,
        pool_address=pool_address,
        lower_price=70,
        upper_price=80,
        current_price=75,
        in_range=in_range,
        edge_pct=edge_pct,
        liquidity_usd=500,
        fees_usd=1,
        mint_a="So111",
        mint_b="EPjF",
        pool_label="SOL/USDC",
    )


def test_pick_rebalance_target_oob_only():
    positions = [
        _pos("in1", in_range=True, edge_pct=1.0),
        _pos("oob1", in_range=False, edge_pct=3.0),
        _pos("oob2", in_range=False, edge_pct=7.0),
    ]
    target, msg = pick_rebalance_target(positions, oob_only=True, edge_threshold=5.0)
    assert target is not None
    assert target.address == "oob2"
    assert msg == ""


def test_pick_rebalance_target_oob_only_idle_when_all_in_range():
    positions = [_pos("in1", in_range=True, edge_pct=1.0)]
    target, msg = pick_rebalance_target(positions, oob_only=True, edge_threshold=5.0)
    assert target is None
    assert "in range" in msg.lower()


def test_pick_rebalance_target_edge_threshold():
    positions = [
        _pos("near", in_range=True, edge_pct=3.0),
        _pos("far", in_range=True, edge_pct=8.0),
    ]
    target, msg = pick_rebalance_target(positions, oob_only=False, edge_threshold=5.0)
    assert target is not None
    assert target.address == "near"
    assert msg == ""


def test_position_pool_address_from_nested_whirlpool():
    row = {
        "whirlpool": {
            "address": "PoolAddr123",
            "tokenA": {"symbol": "SOL"},
            "tokenB": {"symbol": "USDC"},
        }
    }
    assert OrcaBandService._position_pool_address(row) == "PoolAddr123"
    assert OrcaBandService._pool_meta_from_row(row) == "SOL/USDC"


def test_fetch_positions_filters_primary_pool_when_monitor_off():
    service = OrcaBandService(
        {"orca_sol_usdc_pool": "primary", "orca_monitor_all_pools": 0}
    )

    class FakeResponse:
        def raise_for_status(self) -> None:
            return None

        def json(self) -> dict:
            return {
                "data": {
                    "positions": [
                        {
                            "address": "pos1",
                            "whirlpoolAddress": "primary",
                            "priceLower": 70,
                            "priceUpper": 80,
                            "valueUsdc": 100,
                        },
                        {
                            "address": "pos2",
                            "whirlpoolAddress": "other",
                            "priceLower": 1,
                            "priceUpper": 2,
                            "valueUsdc": 200,
                        },
                    ]
                }
            }

    service.session = type("S", (), {"get": lambda *a, **k: FakeResponse()})()
    views = service._fetch_positions("wallet", 75.0)
    assert len(views) == 1
    assert views[0].address == "pos1"


if __name__ == "__main__":
    test_pick_rebalance_target_oob_only()
    test_pick_rebalance_target_oob_only_idle_when_all_in_range()
    test_pick_rebalance_target_edge_threshold()
    test_position_pool_address_from_nested_whirlpool()
    test_fetch_positions_filters_primary_pool_when_monitor_off()
    print("orca position select tests passed")