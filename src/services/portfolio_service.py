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

            kamino_apy = metrics.get("kaminoApy", {}).get("vault", {})
            # Kamino APR fields are decimal fractions (0.12 == 12%).
            apr_24h = clamp_pct(fraction_to_pct(kamino_apy.get("apr24h")))
            apr_7d = clamp_pct(fraction_to_pct(kamino_apy.get("apr7d")))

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
                apr_24h=apr_24h,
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
            summary.kamino_value_usd = sum(p.current_value_usd for p in positions)
            summary.total_value_usd = summary.kamino_value_usd
            summary.total_fees_usd = sum(p.fees_harvested_usd for p in positions)
            summary.total_rewards_usd = sum(p.rewards_usd for p in positions)
            summary.total_deposited_usd = sum(p.deposited_usd for p in positions)
            summary.total_pnl_usd = sum(p.pnl_usd for p in positions)
            weighted_apr_24h = sum(p.apr_24h * p.current_value_usd for p in positions)
            weighted_apr_7d = sum(p.apr_7d * p.current_value_usd for p in positions)
            summary.average_apr_24h = (
                weighted_apr_24h / summary.kamino_value_usd if summary.kamino_value_usd else 0.0
            )
            summary.average_apr = (
                weighted_apr_7d / summary.kamino_value_usd if summary.kamino_value_usd else 0.0
            )
            weighted_in_range = sum(p.in_range_pct * p.current_value_usd for p in positions)
            summary.in_range_pct = (
                weighted_in_range / summary.kamino_value_usd if summary.kamino_value_usd else 0.0
            )

        summary.fetched_at = _now_iso()
        return summary

    def fetch_orca_portfolio(self, wallet: str) -> PortfolioSummary:
        """Build overview metrics from Orca CLMM bands (not Kamino pool strategies)."""
        wallet = wallet.strip()
        summary = PortfolioSummary(wallet=wallet)
        if not wallet:
            summary.errors.append("Wallet address is required.")
            return summary
        if not is_source_enabled(self.settings, "orca_api"):
            summary.errors.append(
                "Orca API is disabled in Settings. Enable it to load Orca band overview."
            )
            summary.fetched_at = _now_iso()
            return summary

        try:
            from src.services.orca_auto_state import rebalance_cost_summary
            from src.services.orca_band_service import OrcaBandService

            snapshot = OrcaBandService(self.settings).fetch_snapshot(wallet)
            summary.errors.extend(snapshot.errors)
            self._apply_orca_snapshot(summary, snapshot)
            costs = rebalance_cost_summary()
            summary.total_fees_usd += float(costs.get("total_fees_usd", 0) or 0)
            if not summary.orca_positions and snapshot.wallet_sol <= 0 and snapshot.wallet_usdc <= 0:
                summary.errors.append(
                    "No Orca SOL/USDC band detected. Fund the hot wallet and create a band on the Orca tab."
                )
        except Exception as exc:
            logger.exception("Failed loading Orca portfolio overview")
            summary.errors.append(f"Orca overview failed: {exc}")

        summary.fetched_at = _now_iso()
        return summary

    def fetch_overview(
        self,
        main_wallet: str,
        *,
        hot_wallet: str = "",
    ) -> PortfolioSummary:
        """Orca is the only LP source; Kamino is swap routing only."""
        target = hot_wallet.strip() or main_wallet.strip()
        return self.fetch_orca_portfolio(target)

    def merge_orca_positions(self, summary: PortfolioSummary, orca_wallet: str) -> None:
        """Add Orca CLMM band value from a second wallet (typically the hot wallet)."""
        orca_wallet = orca_wallet.strip()
        if not orca_wallet:
            return
        if orca_wallet == summary.wallet.strip():
            self._merge_orca_same_wallet(summary, orca_wallet)
            return
        if not is_source_enabled(self.settings, "orca_api"):
            summary.errors.append("Orca API disabled — enable in Settings to include Orca band value.")
            return

        try:
            from src.services.orca_band_service import OrcaBandService

            snapshot = OrcaBandService(self.settings).fetch_snapshot(orca_wallet)
            summary.errors.extend(snapshot.errors)
            kamino_value = summary.kamino_value_usd or sum(
                p.current_value_usd for p in summary.positions
            )
            rows, metrics = self._orca_rows_from_snapshot(snapshot)
            summary.orca_positions = rows
            summary.orca_value_usd = metrics["orca_value_usd"]
            summary.kamino_value_usd = kamino_value
            summary.total_value_usd = kamino_value + metrics["orca_value_usd"]
            summary.total_fees_usd += metrics["fees_total"]
            combined = kamino_value + metrics["orca_value_usd"]
            if combined > 0:
                summary.average_apr_24h = (
                    summary.average_apr_24h * kamino_value
                    + metrics["average_apr_24h"] * metrics["orca_value_usd"]
                ) / combined
                summary.average_apr = (
                    summary.average_apr * kamino_value
                    + metrics["average_apr_7d"] * metrics["orca_value_usd"]
                ) / combined
                summary.in_range_pct = (
                    summary.in_range_pct * kamino_value
                    + metrics["in_range_pct"] * metrics["orca_value_usd"]
                ) / combined
        except Exception as exc:
            logger.exception("Failed merging Orca positions into overview")
            summary.errors.append(f"Orca overview merge failed: {exc}")

    def _merge_orca_same_wallet(self, summary: PortfolioSummary, wallet: str) -> None:
        if not is_source_enabled(self.settings, "orca_api"):
            return
        try:
            from src.services.orca_band_service import OrcaBandService

            snapshot = OrcaBandService(self.settings).fetch_snapshot(wallet)
            summary.errors.extend(snapshot.errors)
            kamino_value = summary.kamino_value_usd or sum(
                p.current_value_usd for p in summary.positions
            )
            self._apply_orca_snapshot(summary, snapshot)
            summary.kamino_value_usd = kamino_value
            summary.total_value_usd = kamino_value + summary.orca_value_usd
        except Exception as exc:
            logger.exception("Failed merging Orca positions into overview")
            summary.errors.append(f"Orca overview merge failed: {exc}")

    @staticmethod
    def _orca_rows_from_snapshot(snapshot: Any) -> tuple[list[dict[str, Any]], dict[str, float]]:
        rows: list[dict[str, Any]] = []
        orca_value = 0.0
        fees_total = 0.0
        weighted_apr_24h = 0.0
        weighted_apr_7d = 0.0
        weighted_in_range = 0.0

        for pos in snapshot.positions:
            value = float(pos.liquidity_usd or 0)
            fees = float(pos.fees_usd or 0)
            orca_value += value
            fees_total += fees
            apr_24h = float(getattr(pos, "apr_24h", 0) or snapshot.pool_apr_24h or 0)
            apr_7d = float(getattr(pos, "apr_7d", 0) or snapshot.pool_apr_7d or 0)
            in_range_pct = 100.0 if pos.in_range else 0.0
            weighted_apr_24h += apr_24h * value
            weighted_apr_7d += apr_7d * value
            weighted_in_range += in_range_pct * value
            rows.append(
                {
                    "address": pos.address,
                    "pair": getattr(pos, "pool_label", None) or getattr(snapshot, "pool_label", "SOL/USDC"),
                    "pool_address": getattr(pos, "pool_address", "") or getattr(snapshot, "pool_address", ""),
                    "value_usd": value,
                    "fees_usd": fees,
                    "in_range": bool(pos.in_range),
                    "lower_price": float(pos.lower_price or 0),
                    "upper_price": float(pos.upper_price or 0),
                    "apr_24h": apr_24h,
                    "apr_7d": apr_7d,
                    "edge_pct": float(pos.edge_pct or 0),
                    "current_price": float(getattr(pos, "current_price", 0) or 0),
                }
            )

        if orca_value > 0:
            avg_apr_24h = weighted_apr_24h / orca_value
            avg_apr_7d = weighted_apr_7d / orca_value
            in_range_pct = weighted_in_range / orca_value
        else:
            avg_apr_24h = float(snapshot.pool_apr_24h or 0)
            avg_apr_7d = float(snapshot.pool_apr_7d or 0)
            in_range_pct = 0.0

        return rows, {
            "orca_value_usd": orca_value,
            "fees_total": fees_total,
            "average_apr_24h": avg_apr_24h,
            "average_apr_7d": avg_apr_7d,
            "in_range_pct": in_range_pct,
        }

    def _apply_orca_snapshot(self, summary: PortfolioSummary, snapshot: Any) -> None:
        rows, metrics = self._orca_rows_from_snapshot(snapshot)
        summary.orca_positions = rows
        summary.orca_value_usd = metrics["orca_value_usd"]
        summary.total_value_usd = metrics["orca_value_usd"]
        summary.kamino_value_usd = 0.0
        summary.total_fees_usd = metrics["fees_total"]
        summary.average_apr_24h = metrics["average_apr_24h"]
        summary.average_apr = metrics["average_apr_7d"]
        summary.in_range_pct = metrics["in_range_pct"]
        summary.orca_pool_price_history_7d = list(
            getattr(snapshot, "pool_price_history_7d", []) or []
        )


def _infer_dex(metrics: dict[str, Any]) -> str:
    for key in ("strategyDex", "dex", "poolDex"):
        if metrics.get(key):
            return str(metrics[key])
    return "Kamino"


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")