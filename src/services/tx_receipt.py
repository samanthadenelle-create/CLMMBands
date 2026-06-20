"""Read actual settled amounts from a confirmed Solana transaction.

After a broadcast we only have a signature. To record real (not estimated)
rebalance costs, we fetch the transaction and diff pre/post balances:

- the exact **network fee** paid (lamports), and
- the owner's **token balance deltas** per mint (e.g. how much USDC actually
  arrived from a swap, how much SOL/USDC came back from a close).

``parse_settlement`` is pure and unit-tested; ``fetch_settlement`` adds the RPC
call. Both are best-effort — callers fall back to estimates on any failure.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from typing import Any

import requests

logger = logging.getLogger(__name__)

LAMPORTS_PER_SOL = 1_000_000_000


@dataclass
class Settlement:
    signature: str
    fee_sol: float = 0.0
    sol_delta: float = 0.0  # owner SOL change (includes fee), in SOL
    token_deltas: dict[str, float] = field(default_factory=dict)  # mint -> ui amount delta
    found: bool = False


def _ui_amount(entry: dict[str, Any]) -> float:
    amt = entry.get("uiTokenAmount", {}) if isinstance(entry, dict) else {}
    ui = amt.get("uiAmount")
    if ui is not None:
        try:
            return float(ui)
        except (TypeError, ValueError):
            return 0.0
    raw = amt.get("amount")
    decimals = amt.get("decimals", 0)
    try:
        return float(raw) / (10 ** int(decimals))
    except (TypeError, ValueError):
        return 0.0


def parse_settlement(tx_json: dict[str, Any], owner: str, signature: str = "") -> Settlement:
    """Diff pre/post balances for ``owner`` from a getTransaction result."""
    out = Settlement(signature=signature)
    if not isinstance(tx_json, dict):
        return out
    meta = tx_json.get("meta") or {}
    if not isinstance(meta, dict) or not meta:
        return out
    out.found = True

    fee = meta.get("fee")
    if fee is not None:
        try:
            out.fee_sol = int(fee) / LAMPORTS_PER_SOL
        except (TypeError, ValueError):
            out.fee_sol = 0.0

    # Account keys can live in different spots depending on encoding.
    message = (tx_json.get("transaction") or {}).get("message") or {}
    keys_raw = message.get("accountKeys") or []
    account_keys: list[str] = []
    for k in keys_raw:
        if isinstance(k, str):
            account_keys.append(k)
        elif isinstance(k, dict):
            account_keys.append(str(k.get("pubkey", "")))

    pre = meta.get("preBalances") or []
    post = meta.get("postBalances") or []
    if owner in account_keys:
        idx = account_keys.index(owner)
        if idx < len(pre) and idx < len(post):
            out.sol_delta = (int(post[idx]) - int(pre[idx])) / LAMPORTS_PER_SOL

    pre_tok = {(_owner(e), e.get("mint")): _ui_amount(e) for e in (meta.get("preTokenBalances") or [])}
    post_tok = {(_owner(e), e.get("mint")): _ui_amount(e) for e in (meta.get("postTokenBalances") or [])}
    mints = {mint for (own, mint) in list(pre_tok) + list(post_tok) if own == owner and mint}
    for mint in mints:
        delta = post_tok.get((owner, mint), 0.0) - pre_tok.get((owner, mint), 0.0)
        if abs(delta) > 1e-12:
            out.token_deltas[str(mint)] = round(delta, 9)
    return out


def _owner(entry: dict[str, Any]) -> str:
    return str(entry.get("owner", "")) if isinstance(entry, dict) else ""


def fetch_settlement(
    session: requests.Session,
    rpc_url: str,
    signature: str,
    owner: str,
    *,
    timeout: float = 20.0,
) -> Settlement:
    if not (rpc_url and signature and owner):
        return Settlement(signature=signature)
    payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "getTransaction",
        "params": [
            signature,
            {"encoding": "jsonParsed", "maxSupportedTransactionVersion": 0, "commitment": "confirmed"},
        ],
    }
    try:
        resp = session.post(rpc_url, json=payload, timeout=timeout)
        resp.raise_for_status()
        result = resp.json().get("result")
        if not result:
            return Settlement(signature=signature)
        return parse_settlement(result, owner, signature)
    except Exception as exc:  # noqa: BLE001 - best-effort
        logger.warning("Settlement fetch failed for %s: %s", signature[:12], exc)
        return Settlement(signature=signature)
