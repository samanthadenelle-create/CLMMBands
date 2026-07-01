from __future__ import annotations

import asyncio
import logging
from concurrent.futures import ThreadPoolExecutor, TimeoutError as FuturesTimeoutError
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any

import requests
from solders.pubkey import Pubkey
from solana.rpc.async_api import AsyncClient
from solders.keypair import Keypair

from src.data_sources import is_source_enabled
from src.services.http_utils import create_http_session, format_api_error
from src.services.jupiter_client import SOL_MINT, USDC_MINT

logger = logging.getLogger(__name__)

ORCA_API_BASE = "https://api.orca.so/v2/solana"
DEFAULT_SOL_USDC_POOL = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"
SOL_RESERVE_LAMPORTS = 50_000_000  # 0.05 SOL for fees
ABSOLUTE_MIN_BAND_WIDTH_PCT = 3.0
TIGHT_BAND_WIDTH_PCT = 4.0
TIGHT_REBALANCE_EDGE_PCT = 2.0
MIN_TICK_SPANS = 4
DEPOSIT_BUFFER_FRACTION = 0.95  # headroom for swap lag, fees, and slippage caps
RPC_TIMEOUT_SEC = 45
ASYNC_TASK_TIMEOUT_SEC = 90
_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="orca-async")


@dataclass
class OptimalBandRange:
    lower_price: float
    upper_price: float
    tick_lower: int
    tick_upper: int
    band_width_pct: float
    current_price: float
    rationale: str


@dataclass
class DepositPlan:
    sol_amount: float
    usdc_amount: float
    sol_lamports: int
    usdc_micro: int
    liquidity: int
    needs_swap: bool
    swap_sol_amount: float
    swap_usdc_out_est: float
    note: str


@dataclass
class OrcaPositionView:
    address: str
    pool_address: str
    lower_price: float
    upper_price: float
    current_price: float
    in_range: bool
    edge_pct: float
    liquidity_usd: float
    fees_usd: float
    mint_a: str
    mint_b: str
    pool_label: str = "SOL/USDC"
    apr_24h: float = 0.0
    apr_7d: float = 0.0


@dataclass
class OrcaBandSnapshot:
    wallet: str
    pool_address: str
    pool_label: str
    current_price: float
    tick_spacing: int
    tvl_usd: float
    wallet_sol: float
    wallet_usdc: float
    positions: list[OrcaPositionView] = field(default_factory=list)
    recommended_range: OptimalBandRange | None = None
    deposit_plan: DepositPlan | None = None
    pool_apr_24h: float = 0.0
    pool_apr_7d: float = 0.0
    pool_price_history_7d: list[float] = field(default_factory=list)
    fetched_at: str = ""
    errors: list[str] = field(default_factory=list)


def _run_async(coro: Any, *, timeout: float = ASYNC_TASK_TIMEOUT_SEC) -> Any:
    def _runner() -> Any:
        loop = asyncio.new_event_loop()
        try:
            asyncio.set_event_loop(loop)
            return loop.run_until_complete(coro)
        finally:
            loop.close()
            asyncio.set_event_loop(None)

    future = _executor.submit(_runner)
    try:
        return future.result(timeout=timeout)
    except FuturesTimeoutError as exc:
        raise TimeoutError(f"Orca RPC task timed out after {timeout:.0f}s") from exc


class OrcaBandService:
    def __init__(self, settings: dict[str, Any] | None = None) -> None:
        self.settings = settings or {}
        self.session = create_http_session(proxy_url=str(self.settings.get("proxy_url", "")))

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        self.session = create_http_session(proxy_url=str(self.settings.get("proxy_url", "")))

    def pool_address(self) -> str:
        return str(self.settings.get("orca_sol_usdc_pool", DEFAULT_SOL_USDC_POOL)).strip()

    def monitor_all_pools(self) -> bool:
        return bool(int(self.settings.get("orca_monitor_all_pools", 1) or 0))

    def fetch_snapshot(self, wallet: str, *, sol_deposit: float | None = None) -> OrcaBandSnapshot:
        wallet = wallet.strip()
        snapshot = OrcaBandSnapshot(
            wallet=wallet,
            pool_address=self.pool_address(),
            pool_label="SOL/USDC",
            current_price=0.0,
            tick_spacing=0,
            tvl_usd=0.0,
            wallet_sol=0.0,
            wallet_usdc=0.0,
            fetched_at=datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
        )
        if not wallet:
            snapshot.errors.append("Wallet address required.")
            return snapshot

        try:
            pool = self._fetch_pool(snapshot.pool_address)
            snapshot.current_price = float(pool.get("price") or 0)
            snapshot.tick_spacing = int(pool.get("tickSpacing") or 0)
            snapshot.tvl_usd = float(pool.get("tvlUsdc") or 0)
            snapshot.pool_label = self._pool_pair_label(pool)
            snapshot.pool_apr_24h, snapshot.pool_apr_7d = self._pool_yield_aprs(pool)
            snapshot.pool_price_history_7d = self._pool_price_history(pool)
        except Exception as exc:
            snapshot.errors.append(format_api_error(exc, service="Orca API"))
            return snapshot

        balances: dict[str, float] | None = None
        if is_source_enabled(self.settings, "solana_rpc"):
            try:
                balances = self._fetch_wallet_balances_sync(wallet)
                snapshot.wallet_sol = balances["sol"]
                snapshot.wallet_usdc = balances["usdc"]
            except Exception as exc:
                snapshot.errors.append(f"RPC balance fetch failed: {exc}")
        else:
            snapshot.errors.append("Solana RPC disabled in Settings — enable to plan deposits.")

        try:
            snapshot.positions = self._fetch_positions(
                wallet,
                snapshot.current_price,
                pool_apr_24h=snapshot.pool_apr_24h,
                pool_apr_7d=snapshot.pool_apr_7d,
            )
        except Exception as exc:
            snapshot.errors.append(format_api_error(exc, service="Orca positions"))

        if snapshot.current_price > 0 and snapshot.tick_spacing > 0:
            snapshot.recommended_range = self._compute_optimal_range(
                price=snapshot.current_price,
                tick_spacing=snapshot.tick_spacing,
                decimals_a=9,
                decimals_b=6,
            )
            if snapshot.wallet_sol > 0:
                try:
                    snapshot.deposit_plan = _run_async(
                        self._build_deposit_plan(
                            pool=pool,
                            wallet=wallet,
                            wallet_sol=snapshot.wallet_sol,
                            wallet_usdc=snapshot.wallet_usdc,
                            band_range=snapshot.recommended_range,
                            sol_deposit=sol_deposit,
                            balances=balances,
                        ),
                        timeout=ASYNC_TASK_TIMEOUT_SEC,
                    )
                except Exception as exc:
                    logger.exception("Deposit plan failed")
                    snapshot.errors.append(f"Deposit plan failed: {exc}")

        return snapshot

    def _fetch_pool(self, address: str) -> dict[str, Any]:
        response = self.session.get(f"{ORCA_API_BASE}/pools/{address}", timeout=30)
        response.raise_for_status()
        payload = response.json()
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, dict):
            raise ValueError("Unexpected Orca pool response")
        return data

    @staticmethod
    def _pool_pair_label(pool: dict[str, Any]) -> str:
        token_a = pool.get("tokenA") or {}
        token_b = pool.get("tokenB") or {}
        sym_a = token_a.get("symbol", "A")
        sym_b = token_b.get("symbol", "B")
        return f"{sym_a}/{sym_b}"

    @staticmethod
    def _pool_price_history(pool: dict[str, Any]) -> list[float]:
        raw = pool.get("priceHistory7d")
        if not isinstance(raw, list):
            return []
        history: list[float] = []
        for point in raw:
            try:
                history.append(float(point))
            except (TypeError, ValueError):
                continue
        return history

    @staticmethod
    def _pool_yield_aprs(pool: dict[str, Any]) -> tuple[float, float]:
        """Annualized pool fee APR from Orca stats.yieldOverTvl (period return / TVL)."""
        stats = pool.get("stats") if isinstance(pool.get("stats"), dict) else {}
        y24 = float((stats.get("24h") or {}).get("yieldOverTvl") or 0)
        y7 = float((stats.get("7d") or {}).get("yieldOverTvl") or 0)
        apr_24h = y24 * 365 * 100
        apr_7d = (y7 / 7) * 365 * 100 if y7 else 0.0
        return apr_24h, apr_7d

    @staticmethod
    def _extract_position_rows(payload: Any) -> list[dict[str, Any]]:
        if not isinstance(payload, dict):
            return []
        data = payload.get("data")
        if isinstance(data, list):
            return [row for row in data if isinstance(row, dict)]
        if isinstance(data, dict):
            positions = data.get("positions")
            if isinstance(positions, list):
                return [row for row in positions if isinstance(row, dict)]
        return []

    @staticmethod
    def _position_pool_address(row: dict[str, Any]) -> str:
        raw = row.get("whirlpoolAddress") or row.get("poolAddress") or ""
        if not raw:
            whirlpool_field = row.get("whirlpool")
            if isinstance(whirlpool_field, str):
                raw = whirlpool_field
            elif isinstance(whirlpool_field, dict):
                raw = (
                    whirlpool_field.get("address")
                    or whirlpool_field.get("whirlpoolAddress")
                    or whirlpool_field.get("poolAddress")
                    or ""
                )
        return str(raw or "").strip()

    @staticmethod
    def _pool_meta_from_row(row: dict[str, Any]) -> str:
        whirlpool = row.get("whirlpool") or row.get("pool") or {}
        if isinstance(whirlpool, dict):
            token_a = whirlpool.get("tokenA") or {}
            token_b = whirlpool.get("tokenB") or {}
            sym_a = token_a.get("symbol") if isinstance(token_a, dict) else None
            sym_b = token_b.get("symbol") if isinstance(token_b, dict) else None
            if sym_a and sym_b:
                return f"{sym_a}/{sym_b}"
        token_a = row.get("tokenA") or {}
        token_b = row.get("tokenB") or {}
        if isinstance(token_a, dict) and isinstance(token_b, dict):
            sym_a = token_a.get("symbol")
            sym_b = token_b.get("symbol")
            if sym_a and sym_b:
                return f"{sym_a}/{sym_b}"
        return ""

    def _resolve_pool_meta(
        self,
        pool_addr: str,
        cache: dict[str, tuple[str, float, float]],
        *,
        default_apr_24h: float = 0.0,
        default_apr_7d: float = 0.0,
    ) -> tuple[str, float, float]:
        if not pool_addr:
            return "Unknown", default_apr_24h, default_apr_7d
        if pool_addr in cache:
            return cache[pool_addr]
        label = f"{pool_addr[:8]}…"
        apr_24h = default_apr_24h
        apr_7d = default_apr_7d
        try:
            pool = self._fetch_pool(pool_addr)
            label = self._pool_pair_label(pool)
            apr_24h, apr_7d = self._pool_yield_aprs(pool)
        except Exception as exc:  # noqa: BLE001 - best-effort label lookup
            logger.debug("Pool meta lookup failed for %s: %s", pool_addr, exc)
        cache[pool_addr] = (label, apr_24h, apr_7d)
        return cache[pool_addr]

    def _fetch_positions(
        self,
        wallet: str,
        current_price: float,
        *,
        pool_apr_24h: float = 0.0,
        pool_apr_7d: float = 0.0,
    ) -> list[OrcaPositionView]:
        response = self.session.get(
            f"{ORCA_API_BASE}/positions",
            params={"addresses": wallet},
            timeout=30,
        )
        response.raise_for_status()
        rows = self._extract_position_rows(response.json())

        primary_pool = self.pool_address()
        monitor_all = self.monitor_all_pools()
        pool_cache: dict[str, tuple[str, float, float]] = {}
        if primary_pool:
            pool_cache[primary_pool] = ("SOL/USDC", pool_apr_24h, pool_apr_7d)

        views: list[OrcaPositionView] = []
        for row in rows:
            whirlpool = self._position_pool_address(row)
            if not monitor_all and whirlpool and whirlpool != primary_pool:
                continue
            pool_addr = whirlpool or primary_pool
            row_label = self._pool_meta_from_row(row)
            if row_label:
                pool_label, pos_apr_24h, pos_apr_7d = row_label, pool_apr_24h, pool_apr_7d
            else:
                pool_label, pos_apr_24h, pos_apr_7d = self._resolve_pool_meta(
                    pool_addr,
                    pool_cache,
                    default_apr_24h=pool_apr_24h,
                    default_apr_7d=pool_apr_7d,
                )
            lower = float(row.get("priceLower") or row.get("lowerPrice") or 0)
            upper = float(row.get("priceUpper") or row.get("upperPrice") or 0)
            price = float(row.get("price") or current_price or 0)
            in_range = lower <= price <= upper if lower and upper else False
            lower_edge = abs(price - lower) / price * 100 if price and lower else 0
            upper_edge = abs(upper - price) / price * 100 if price and upper else 0
            edge_pct = min(lower_edge, upper_edge)
            value_usd = float(
                row.get("tvlUsdc")
                or row.get("valueUsdc")
                or row.get("valueUsd")
                or row.get("balanceUsd")
                or 0
            )
            fees_usd = float(row.get("feesUsdc") or row.get("feesUsd") or row.get("fees") or 0)
            views.append(
                OrcaPositionView(
                    address=str(row.get("address") or row.get("positionMint") or ""),
                    pool_address=pool_addr,
                    pool_label=pool_label,
                    lower_price=lower,
                    upper_price=upper,
                    current_price=price,
                    in_range=in_range,
                    edge_pct=edge_pct,
                    liquidity_usd=value_usd,
                    fees_usd=fees_usd,
                    mint_a=str(row.get("tokenMintA") or SOL_MINT),
                    mint_b=str(row.get("tokenMintB") or USDC_MINT),
                    apr_24h=pos_apr_24h,
                    apr_7d=pos_apr_7d,
                )
            )
        views.sort(
            key=lambda pos: (
                pos.in_range,
                -pos.edge_pct if not pos.in_range else pos.edge_pct,
                -pos.liquidity_usd,
            )
        )
        return views

    def _ta_suggestion(self, price: float):
        """Return a volatility-based RangeSuggestion, or None to use fixed width."""
        if not bool(int(self.settings.get("ta_range_enabled", 1) or 0)):
            return None
        try:
            from src.services.ta_range_service import TaRangeService

            return TaRangeService(self.settings).suggest(price)
        except Exception as exc:  # noqa: BLE001 - TA is advisory; never block a band
            logger.warning("TA range suggestion failed: %s", exc)
            return None

    def _compute_optimal_range(
        self,
        *,
        price: float,
        tick_spacing: int,
        decimals_a: int,
        decimals_b: int,
    ) -> OptimalBandRange:
        from orca_whirlpool.utils import PriceMath

        tight = bool(int(self.settings.get("orca_tight_bands", 0) or 0))
        fixed_width = float(self.settings.get("band_width_pct", 10.0))
        if tight:
            fixed_width = min(fixed_width, TIGHT_BAND_WIDTH_PCT)
        suggestion = self._ta_suggestion(price)
        band_width_pct = suggestion.band_width_pct if suggestion else fixed_width
        if tight:
            band_width_pct = min(band_width_pct, TIGHT_BAND_WIDTH_PCT)
        band_width_pct = max(band_width_pct, ABSOLUTE_MIN_BAND_WIDTH_PCT)
        half = band_width_pct / 200.0
        lower_price = Decimal(str(price * (1 - half)))
        upper_price = Decimal(str(price * (1 + half)))

        tick_lower = PriceMath.price_to_initializable_tick_index(
            lower_price, decimals_a, decimals_b, tick_spacing
        )
        tick_upper = PriceMath.price_to_initializable_tick_index(
            upper_price, decimals_a, decimals_b, tick_spacing
        )
        min_span = max(tick_spacing, MIN_TICK_SPANS * tick_spacing)
        if tick_upper - tick_lower < min_span:
            tick_upper = tick_lower + min_span

        actual_lower = float(
            PriceMath.tick_index_to_price(tick_lower, decimals_a, decimals_b)
        )
        actual_upper = float(
            PriceMath.tick_index_to_price(tick_upper, decimals_a, decimals_b)
        )

        edge_threshold = (
            TIGHT_REBALANCE_EDGE_PCT
            if tight
            else float(self.settings.get("rebalance_edge_pct", 5.0))
        )
        if suggestion:
            rationale = (
                f"AI/TA width {band_width_pct:.1f}% (±{band_width_pct / 2:.1f}%) from {suggestion.source}. "
                f"{suggestion.rationale} Rebalance at {edge_threshold:.1f}% from edge."
            )
        else:
            rationale = (
                f"Centered on live pool price with {band_width_pct:.1f}% total width "
                f"(±{band_width_pct / 2:.1f}%). Rebalance alert at {edge_threshold:.1f}% from edge. "
                f"Tick spacing {tick_spacing} on Orca's main SOL/USDC pool. "
                f"(Enable ta_range_enabled for volatility-based sizing.)"
            )
        return OptimalBandRange(
            lower_price=actual_lower,
            upper_price=actual_upper,
            tick_lower=tick_lower,
            tick_upper=tick_upper,
            band_width_pct=band_width_pct,
            current_price=price,
            rationale=rationale,
        )

    def _fetch_wallet_balances_sync(self, wallet: str) -> dict[str, float]:
        from src.services.solana_client import SolanaClient

        client = SolanaClient(
            str(self.settings.get("rpc_url", "https://api.mainnet-beta.solana.com")),
            str(self.settings.get("proxy_url", "")),
        )
        balance_result = client._rpc("getBalance", [wallet])
        if isinstance(balance_result, dict):
            sol_lamports = int(balance_result.get("value") or 0)
        else:
            sol_lamports = int(balance_result or 0)
        usdc = client.get_token_balance(wallet, USDC_MINT)
        usdc_micro = int(usdc * 1_000_000)
        return {
            "sol": sol_lamports / 1_000_000_000,
            "usdc": usdc,
            "sol_lamports": sol_lamports,
            "usdc_micro": usdc_micro,
        }

    async def _fetch_wallet_balances(self, wallet: str) -> dict[str, float]:
        rpc_url = str(self.settings.get("rpc_url", "https://api.mainnet-beta.solana.com"))
        owner = Pubkey.from_string(wallet)
        async with AsyncClient(rpc_url, timeout=RPC_TIMEOUT_SEC) as connection:
            sol_resp = await connection.get_balance(owner)
            sol_lamports = int(sol_resp.value or 0)

            from solana.rpc.types import TokenAccountOpts
            from orca_whirlpool.utils import TokenUtil

            usdc_mint = Pubkey.from_string(USDC_MINT)
            token_resp = await connection.get_token_accounts_by_owner(
                owner,
                TokenAccountOpts(mint=usdc_mint),
            )
            usdc_micro = 0
            for item in token_resp.value or []:
                raw = TokenUtil.deserialize_account(item.account.data, item.account.owner)
                if raw is not None and str(raw.mint) == USDC_MINT:
                    usdc_micro += int(raw.amount)

        return {
            "sol": sol_lamports / 1_000_000_000,
            "usdc": usdc_micro / 1_000_000,
            "sol_lamports": sol_lamports,
            "usdc_micro": usdc_micro,
        }

    async def _build_deposit_plan(
        self,
        *,
        pool: dict[str, Any],
        wallet: str,
        wallet_sol: float,
        wallet_usdc: float,
        band_range: OptimalBandRange,
        sol_deposit: float | None,
        balances: dict[str, float] | None = None,
    ) -> DepositPlan:
        from orca_whirlpool.constants import ORCA_WHIRLPOOL_PROGRAM_ID
        from orca_whirlpool.context import WhirlpoolContext
        from orca_whirlpool.quote import IncreaseLiquidityQuoteParams, QuoteBuilder
        from orca_whirlpool.types import Percentage
        from orca_whirlpool.utils import DecimalUtil

        rpc_url = str(self.settings.get("rpc_url", "https://api.mainnet-beta.solana.com"))
        pool_pubkey = Pubkey.from_string(self.pool_address())
        slippage_bps = int(self.settings.get("jupiter_slippage_bps", 50))
        slippage = Percentage.from_fraction(slippage_bps, 10_000)

        async with AsyncClient(rpc_url, timeout=RPC_TIMEOUT_SEC) as connection:
            ctx = WhirlpoolContext(ORCA_WHIRLPOOL_PROGRAM_ID, connection, Keypair())
            whirlpool = await ctx.fetcher.get_whirlpool(pool_pubkey)
            decimals_a = (await ctx.fetcher.get_token_mint(whirlpool.token_mint_a)).decimals
            decimals_b = (await ctx.fetcher.get_token_mint(whirlpool.token_mint_b)).decimals

        if balances is None:
            balances = await self._fetch_wallet_balances(wallet)
        available_lamports = max(0, balances["sol_lamports"] - SOL_RESERVE_LAMPORTS)
        if sol_deposit is not None and sol_deposit > 0:
            max_target = min(int(sol_deposit * 1_000_000_000), available_lamports)
        else:
            max_target = available_lamports

        if max_target <= 0:
            raise ValueError("Not enough SOL after 0.05 SOL fee reserve.")

        usdc_micro = balances["usdc_micro"]
        budget_usdc_micro = int(usdc_micro * DEPOSIT_BUFFER_FRACTION)
        budget_lamports = int(available_lamports * DEPOSIT_BUFFER_FRACTION)
        price = max(band_range.current_price, 1.0)

        def quote_for(sol_lamports: int):
            try:
                return QuoteBuilder.increase_liquidity_by_input_token(
                    IncreaseLiquidityQuoteParams(
                        input_token_mint=whirlpool.token_mint_a,
                        input_token_amount=sol_lamports,
                        token_mint_a=whirlpool.token_mint_a,
                        token_mint_b=whirlpool.token_mint_b,
                        sqrt_price=whirlpool.sqrt_price,
                        tick_current_index=whirlpool.tick_current_index,
                        tick_lower_index=band_range.tick_lower,
                        tick_upper_index=band_range.tick_upper,
                        slippage_tolerance=slippage,
                    )
                )
            except Exception as exc:
                raise ValueError(
                    f"Band range too narrow or price outside range "
                    f"(${band_range.lower_price:.2f}–${band_range.upper_price:.2f}, "
                    f"width {band_range.band_width_pct:.1f}%). "
                    f"Turn off tight bands or widen band width. ({exc})"
                ) from exc

        def fits_budget(sol_lamports: int) -> bool:
            if sol_lamports <= 0:
                return False
            q = quote_for(sol_lamports)
            if q.liquidity <= 0:
                return False
            shortfall_micro = max(0, q.token_max_b - budget_usdc_micro)
            swap_lamports = int((shortfall_micro / 1e6) / price * 1_000_000_000 * 1.03) + 1
            return sol_lamports + swap_lamports <= budget_lamports

        low = 10_000_000
        high = min(max_target, budget_lamports)
        best = 0
        while low <= high:
            mid = (low + high) // 2
            if fits_budget(mid):
                best = mid
                low = mid + 1
            else:
                high = mid - 1

        if best <= 0:
            raise ValueError(
                "Not enough SOL/USDC for this band. Add funds or widen band width in Settings."
            )

        input_lamports = best
        quote = quote_for(input_lamports)
        needs_swap = quote.token_max_b > budget_usdc_micro
        swap_sol = 0.0
        swap_usdc_out = 0.0
        note = (
            f"Deposit ~{input_lamports / 1e9:.4f} SOL + "
            f"{quote.token_est_b / 1e6:.2f} USDC into centered band "
            f"({int(DEPOSIT_BUFFER_FRACTION * 100)}% of wallet to leave headroom)."
        )
        if needs_swap:
            shortfall_micro = max(0, quote.token_max_b - budget_usdc_micro)
            swap_usdc_out = shortfall_micro / 1e6
            swap_lamports = min(
                budget_lamports - input_lamports,
                int(swap_usdc_out / price * 1_000_000_000 * 1.03) + 1,
            )
            swap_sol = swap_lamports / 1e9
            note = (
                f"Deposit ~{input_lamports / 1e9:.4f} SOL + ~{quote.token_est_b / 1e6:.2f} USDC "
                f"({int(DEPOSIT_BUFFER_FRACTION * 100)}% buffer). "
                f"Swap ~{swap_sol:.4f} SOL → USDC first (wallet has {wallet_usdc:.2f} USDC)."
            )

        return DepositPlan(
            sol_amount=input_lamports / 1e9,
            usdc_amount=quote.token_est_b / 1e6,
            sol_lamports=input_lamports,
            usdc_micro=int(quote.token_est_b),
            liquidity=int(quote.liquidity),
            needs_swap=needs_swap,
            swap_sol_amount=swap_sol,
            swap_usdc_out_est=swap_usdc_out,
            note=note,
        )