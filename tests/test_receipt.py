"""Tests for the transaction settlement parser (run standalone or via pytest)."""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from src.services.tx_receipt import parse_settlement


def approx(a: float, b: float, tol: float = 1e-9) -> bool:
    return abs(a - b) < tol


def test_parse_settlement_fee_and_token_delta():
    owner = "OWNER_PUBKEY"
    usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    tx = {
        "meta": {
            "fee": 5000,
            "preBalances": [1_000_000_000, 0],
            "postBalances": [994_995_000, 0],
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
    assert approx(s.token_deltas[usdc], 31.0)
    assert s.sol_delta < 0


def test_parse_settlement_accountkeys_dict_form():
    owner = "OWNER2"
    tx = {
        "meta": {"fee": 10000, "preBalances": [500, 0], "postBalances": [490, 0]},
        "transaction": {"message": {"accountKeys": [{"pubkey": owner}, {"pubkey": "X"}]}},
    }
    s = parse_settlement(tx, owner)
    assert s.found
    assert approx(s.fee_sol, 0.00001)


def test_parse_settlement_raw_amount_fallback():
    owner = "O"
    mint = "M"
    tx = {
        "meta": {
            "fee": 0,
            "preBalances": [0],
            "postBalances": [0],
            "preTokenBalances": [{"owner": owner, "mint": mint, "uiTokenAmount": {"amount": "1000000", "decimals": 6}}],
            "postTokenBalances": [{"owner": owner, "mint": mint, "uiTokenAmount": {"amount": "3500000", "decimals": 6}}],
        },
        "transaction": {"message": {"accountKeys": [owner]}},
    }
    s = parse_settlement(tx, owner)
    assert approx(s.token_deltas[mint], 2.5)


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
