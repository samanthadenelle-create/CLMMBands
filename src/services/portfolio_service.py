from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from typing import Any

from src.data_sources import is_source_enabled
from src.models import PortfolioSummary, Position
from src.services.jupiter_client import JupiterClient
from src.services.kamino_client import KaminoClient, _safe_float
from src.services.solana_client import SolanaClient
from src.services.units import clamp_pct, fraction_to_pct

logger = logging.getLogger(__name__)


class PortfolioService:
    def __init__(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        proxy_url = settings.get("proxy_url", "")
        self.kamino = KaminoClient(
            api_key=settings.get("kamino_api_key", ""),
            proxy_url=proxy_url,
        )
        self.solana = SolanaClient(
            rpc_url=settings.get("rpc_url", ""),
            proxy_url=proxy_url,
        )
        self.jupiter = JupiterClient(
            api_key=settings.get("jupiter_api_key", ""),
            proxy_url=proxy_url,
        )

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        proxy_url = settings.get("proxy_url", "")
        self.kamino.refresh_session(
            api_key=settings.get("kamino_api_key", ""),
            proxy_url=proxy_url,
        )
        self.solana.rpc_url = settings.get("rpc_url", "").rstrip("/")
        self.solana.refresh_session(proxy_url=proxy_url)
        self.jupiter.refresh_session(
            api_key=settings.get("jupiter_api_key", ""),
            proxy_url=proxy_url,
        )

    def test_kamino_connection(self) -> tuple[bool, str]:
        return self.kamino.test_connection()

    def fetch_portfolio(self, wallet: str) -> PortfolioSummary:
        wallet = wallet.strip()
        summary = PortfolioSummary(wallet=wallet)
        if not wallet:
            summary.errors.append("Wallet address is required.")
            return summary

        if not is_source_enabled(self.settings, "kamino_api"):
            summary.errors.append(
                "Kamino API is disabled in Settings. Enable it (requires VPN) to load CLMM positions."
            )
            summary.fetched_at = _now_iso()
            return summary

        if not is_source_enabled(self.settings, "solana_rpc"):
            summary.errors.append(
                "Solana RPC is disabled in Settings. Enable it to match wallet share tokens."
            )
            summary.fetched_at = _now_iso()
            return summary

        try:
            strategies = self.kamino.list_strategies()
            # Defensive: skip malformed strategy rows instead of letting one
            # missing "shareMint" abort the entire portfolio load.
            share_index = {
                item["shareMint"]: item
                for item in strategies
                if isinstance(item, dict) and item.get("shareMint")
            }
            balances = self.solana.get_wallet_token_balances(wallet)
        except Exception as exc:
            logger.exception("Failed loading wallet positions")
            summary.errors.append(f"Failed to load wallet data: {exc}")
            return summary

        holdings: list[tuple[dict[str, Any], float]] = []
        for share_mint, shares in balances.items():
            if shares <= 0:
                continue
            strategy = share_index.get(share_mint)
            if strategy:
                holdings.append((strategy, shares))

        if not holdings:
            summary.fetched_at = _now_iso()
            summary.errors.append("No active Kamino CLMM positions found for this wallet.")
            return summary

        positions: list[Position] = []
        errors: list[str] = []

        def load_position(strategy_info: dict[str, Any], shares: float) -> Position | None:
            address = strategy_info.get("address")
            if not address:
                return None
            try:
                metrics = self.kamino.strategy_metrics(address)
                pnl = self.kamino.user_pnl(address, wallet) or {}
                fees = self.kamino.user_fees_and_rewards(address, wallet) or {}
                range_history = self.kamino.range_history(address, period="7d")
            except Exception as exc:
                errors.append(f"{address[:8]}...: {exc}")
                return None

            vault = metrics.get("apy", {}).get("vault", {})
            share_price = _safe_float(metrics.get("sharePrice"))
            current_value = shares * share_price

            fees_a_usd = _safe_float(fees.get("feesAEarnedUsd"))
            fees_b_usd = _safe_float(fees.get("feesBEarnedUsd"))
            rewards_usd = sum(
                _safe_float(fees.get(key))
                for key in (
                    "rewards0EarnedUsd",
                    "rewards1EarnedUsd",
                    "rewards2EarnedUsd",
                    "kaminoRewards0EarnedUsd",
                    "kaminoRewards1EarnedUsd",
                    "kaminoRewards2EarnedUsd",
                )
            )
            fees_total = fees_a_usd + fees_b_usd

            pnl_usd = _safe_float((pnl.get("totalPnl") or {}).get("usd"))
            deposited_usd = _safe_float((pnl.get("totalCostBasis") or {}).get("usd"))
            il_estimate = pnl_usd - fees_total - rewards_usd

            token_a = metrics.get("tokenA", "A")
            token_b = metrics.get("tokenB", "B")
            lower = _safe_float(vault.get("priceLower"))
            upper = _safe_float(vault.get("priceUpper"))
            current_price = _safe_float(vault.get("poolPrice"))
            in_range = bool(vault.get("strategyOutOfRange") is False)
            if not in_range and current_price and lower and upper:
                in_range = lower <= current_price <= upper

            # Kamino apr7d is a decimal fraction (0.12 == 12%) — convert
            # deterministically rather than guessing on a magnitude threshold.
            apr_7d = clamp_pct(fraction_to_pct(metrics.get("kaminoApy", {}).get("vault", {}).get("apr7d")))

            dex = _infer_dex(metrics)
            in_range_pct = KaminoClient.in_range_from_history(range_history)

            return Position(
                strategy_address=address,
                pair=f"{token_a}/{token_b}",
                dex=dex,
                strategy_type=strategy_info.get("type", "UNKNOWN"),
                shares=shares,
                share_price=share_price,
                current_value_usd=current_value,
                deposited_usd=deposited_usd,
                fees_harvested_usd=fees_total,
                rewards_usd=rewards_usd,
                pnl_usd=pnl_usd,
                il_estimate_usd=il_estimate,
                lower_price=lower,
                upper_price=upper,
                current_price=current_price,
                in_range=in_range,
                in_range_pct=in_range_pct,
                apr_7d=apr_7d,
                token_a=token_a,
                token_b=token_b,
                token_a_mint=metrics.get("tokenAMint", strategy_info.get("tokenAMint", "")),
                token_b_mint=metrics.get("tokenBMint", strategy_info.get("tokenBMint", "")),
                share_mint=strategy_info.get("shareMint", ""),
            )

        max_workers = min(8, len(holdings))
        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            futures = {
                executor.submit(load_position, strategy, shares): strategy.get("address", "")
                for strategy, shares in holdings
            }
            for future in as_completed(futures):
                position = future.result()
                if position:
                    positions.append(position)

        positions.sort(key=lambda item: item.current_value_usd, reverse=True)
        summary.positions = positions
        summary.errors.extend(errors)

        if positions:
            summary.total_value_usd = sum(p.current_value_usd for p in positions)
            summary.total_fees_usd = sum(p.fees_harvested_usd for p in positions)
            summary.total_rewards_usd = sum(p.rewards_usd for p in positions)
            summary.total_deposited_usd = sum(p.deposited_usd for p in positions)
            summary.total_pnl_usd = sum(p.pnl_usd for p in positions)
            weighted_apr = sum(p.apr_7d * p.current_value_usd for p in positions)
            summary.average_apr = (
                weighted_apr / summary.total_value_usd if summary.total_value_usd else 0.0
            )
            weighted_in_range = sum(p.in_range_pct * p.current_value_usd for p in positions)
            summary.in_range_pct = (
                weighted_in_range / summary.total_value_usd if summary.total_value_usd else 0.0
            )

        summary.fetched_at = _now_iso()
        return summary


def _infer_dex(metrics: dict[str, Any]) -> str:
    for key in ("strategyDex", "dex", "poolDex"):
        if metrics.get(key):
            return str(metrics[key])
    return "Kamino"


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")