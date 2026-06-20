from __future__ import annotations

import logging
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from typing import Any, Callable

from src.data_sources import is_source_enabled
from src.models import SwapComparisonResult, SwapVenueQuote
from src.services.jupiter_client import SOL_MINT, USDC_MINT, JupiterClient
from src.services.kamino_kswap_client import DEFAULT_ROUTER_TYPES, KaminoKswapClient
from src.services.raydium_client import RaydiumClient
from src.services.units import already_pct, clamp_pct, fraction_to_pct

logger = logging.getLogger(__name__)

TOKEN_DECIMALS: dict[str, tuple[str, int]] = {
    SOL_MINT: ("SOL", 9),
    USDC_MINT: ("USDC", 6),
}


class SwapComparisonService:
    def __init__(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        proxy = settings.get("proxy_url", "")
        self.jupiter = JupiterClient(
            api_key=settings.get("jupiter_api_key", ""),
            proxy_url=proxy,
        )
        self.kswap = KaminoKswapClient(
            api_key=settings.get("kamino_api_key", ""),
            proxy_url=proxy,
        )
        self.raydium = RaydiumClient(proxy_url=proxy)

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        proxy = settings.get("proxy_url", "")
        self.jupiter.refresh_session(settings.get("jupiter_api_key", ""), proxy)
        self.kswap.refresh_session(settings.get("kamino_api_key", ""), proxy)
        self.raydium.refresh_session(proxy)

    def compare(
        self,
        input_mint: str,
        output_mint: str,
        amount_lamports: str,
        slippage_bps: int | None = None,
        taker: str | None = None,
    ) -> SwapComparisonResult:
        slippage = int(slippage_bps or self.settings.get("jupiter_slippage_bps", 50))
        input_symbol, input_decimals = TOKEN_DECIMALS.get(input_mint, ("TOKEN", 9))
        output_symbol, output_decimals = TOKEN_DECIMALS.get(output_mint, ("TOKEN", 6))
        input_amount = int(amount_lamports) / (10**input_decimals)

        result = SwapComparisonResult(
            input_symbol=input_symbol,
            output_symbol=output_symbol,
            input_amount=input_amount,
            slippage_bps=slippage,
        )

        router_types = self._router_types()
        quotes: list[SwapVenueQuote] = []
        errors: list[str] = []

        tasks: list[tuple[str, Callable[[], list[SwapVenueQuote] | SwapVenueQuote | None]]] = []
        if is_source_enabled(self.settings, "kamino_kswap"):
            tasks.append(
                (
                    "kamino_kswap",
                    lambda: self._quote_kamino_kswap(
                        input_mint, output_mint, amount_lamports, slippage, router_types, output_decimals
                    ),
                )
            )
        else:
            errors.append("kamino_kswap: disabled in Settings")

        if is_source_enabled(self.settings, "jupiter"):
            tasks.append(
                (
                    "jupiter",
                    lambda: self._quote_jupiter(
                        input_mint, output_mint, amount_lamports, slippage, taker, output_decimals
                    ),
                )
            )
        else:
            errors.append("jupiter: disabled in Settings")

        if is_source_enabled(self.settings, "raydium"):
            tasks.append(
                (
                    "raydium",
                    lambda: self._quote_raydium(
                        input_mint, output_mint, amount_lamports, slippage, output_decimals
                    ),
                )
            )
        else:
            errors.append("raydium: disabled in Settings")

        if not tasks:
            result.recommendation = "All swap sources are disabled. Enable at least one in Settings."
            result.errors = errors
            result.fetched_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
            return result

        with ThreadPoolExecutor(max_workers=len(tasks)) as executor:
            future_map = {executor.submit(task): name for name, task in tasks}
            for future in as_completed(future_map):
                source = future_map[future]
                try:
                    payload = future.result()
                    if isinstance(payload, list):
                        quotes.extend(payload)
                    elif payload:
                        quotes.append(payload)
                except Exception as exc:
                    logger.warning("%s quote failed: %s", source, exc)
                    errors.append(f"{source}: {exc}")

        quotes = self._dedupe_quotes(quotes)
        mode = str(self.settings.get("swap_compare_mode", "best_output"))
        quotes = self._sort_quotes(quotes, mode)

        if quotes:
            best = quotes[0]
            for quote in quotes:
                quote.is_best = quote is best
            result.best_venue = f"{best.provider} → {best.venue}"
            result.recommendation = self._build_recommendation(best, quotes, mode)
        else:
            result.recommendation = "No live quotes returned. Check VPN for Kamino and retry."

        result.quotes = quotes
        result.errors = errors
        result.fetched_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        return result

    def _router_types(self) -> list[str]:
        configured = self.settings.get("swap_router_types", DEFAULT_ROUTER_TYPES)
        if isinstance(configured, str):
            return [item.strip() for item in configured.split(",") if item.strip()]
        return list(configured)

    def _quote_kamino_kswap(
        self,
        input_mint: str,
        output_mint: str,
        amount: str,
        slippage_bps: int,
        router_types: list[str],
        output_decimals: int,
    ) -> list[SwapVenueQuote]:
        routes = self.kswap.get_all_quotes(
            input_mint, output_mint, amount, slippage_bps, router_types
        )
        quotes = [
            self._venue_from_kswap_route(route, input_mint, output_mint, output_decimals)
            for route in routes
        ]
        return [quote for quote in quotes if (quote.out_amount_guaranteed or quote.out_amount) > 0]

    def _quote_jupiter(
        self,
        input_mint: str,
        output_mint: str,
        amount: str,
        slippage_bps: int,
        taker: str | None,
        output_decimals: int,
    ) -> SwapVenueQuote | None:
        quote = self.jupiter.get_quote(
            input_mint=input_mint,
            output_mint=output_mint,
            amount=amount,
            slippage_bps=slippage_bps,
            taker=taker,
        )
        out_amount = int(quote.out_amount or 0)
        venues = list(dict.fromkeys(quote.route_labels))
        route_detail = " → ".join(venues) if venues else quote.raw.get("router", "aggregator")
        # Jupiter priceImpactPct is a decimal fraction (0.001 == 0.1%).
        impact = clamp_pct(fraction_to_pct(quote.price_impact))
        fee_bps = float(quote.raw.get("feeBps") or quote.raw.get("platformFee", {}).get("feeBps") or 0)
        return SwapVenueQuote(
            provider="Jupiter API",
            venue="Jupiter Ultra",
            input_mint=input_mint,
            output_mint=output_mint,
            in_amount=int(amount),
            out_amount=out_amount,
            out_amount_guaranteed=int(quote.raw.get("otherAmountThreshold") or out_amount),
            out_display=self._format_amount(out_amount, output_decimals),
            in_usd_value=quote.in_usd_value,
            out_usd_value=quote.out_usd_value,
            price_impact_pct=impact,
            fee_bps=fee_bps,
            route_detail=route_detail,
            raw=quote.raw,
        )

    def _quote_raydium(
        self,
        input_mint: str,
        output_mint: str,
        amount: str,
        slippage_bps: int,
        output_decimals: int,
    ) -> SwapVenueQuote | None:
        data = self.raydium.get_quote(input_mint, output_mint, amount, slippage_bps)
        out_amount = int(data.get("outputAmount") or 0)
        min_out = int(data.get("otherAmountThreshold") or out_amount)
        # Raydium trade API reports priceImpactPct already as a percentage.
        impact = clamp_pct(already_pct(data.get("priceImpactPct")))
        hops = len(data.get("routePlan", []))
        return SwapVenueQuote(
            provider="Raydium API",
            venue="Raydium",
            input_mint=input_mint,
            output_mint=output_mint,
            in_amount=int(amount),
            out_amount=out_amount,
            out_amount_guaranteed=min_out,
            out_display=self._format_amount(out_amount, output_decimals),
            in_usd_value=None,
            out_usd_value=None,
            price_impact_pct=impact,
            fee_bps=0.0,
            route_detail=f"{hops} hop(s) via Raydium pools",
            raw=data,
        )

    def _venue_from_kswap_route(
        self,
        route: dict[str, Any],
        input_mint: str,
        output_mint: str,
        output_decimals: int,
    ) -> SwapVenueQuote:
        amounts = route.get("amountsExactIn") or {}
        out_amount = int(amounts.get("amountOut") or 0)
        out_guaranteed = int(amounts.get("amountOutGuaranteed") or out_amount)
        router_type = str(route.get("routerType", "unknown"))
        venue = KaminoKswapClient.venue_label(router_type)
        impact_bps = float(route.get("priceImpactBps") or 0.0)
        out_decimals = int(route.get("outputTokenDecimals") or output_decimals)
        in_amount = int(amounts.get("amountIn") or 0)
        return SwapVenueQuote(
            provider="Kamino KSwap",
            venue=venue,
            input_mint=input_mint,
            output_mint=output_mint,
            in_amount=in_amount,
            out_amount=out_amount,
            out_amount_guaranteed=out_guaranteed,
            out_display=self._format_amount(out_guaranteed or out_amount, out_decimals),
            in_usd_value=None,
            out_usd_value=None,
            price_impact_pct=impact_bps / 100.0,
            fee_bps=0.0,
            route_detail=f"Router: {router_type}",
            raw=route,
        )

    @staticmethod
    def _format_amount(amount: int, decimals: int) -> str:
        value = amount / (10**decimals)
        return f"{value:,.6f}".rstrip("0").rstrip(".")

    @staticmethod
    def _dedupe_quotes(quotes: list[SwapVenueQuote]) -> list[SwapVenueQuote]:
        seen: set[tuple[str, str]] = set()
        unique: list[SwapVenueQuote] = []
        for quote in quotes:
            key = (quote.provider, quote.venue)
            if key in seen:
                continue
            seen.add(key)
            unique.append(quote)
        return unique

    @staticmethod
    def _sort_quotes(quotes: list[SwapVenueQuote], mode: str) -> list[SwapVenueQuote]:
        if mode == "lowest_fees":
            return sorted(
                quotes,
                key=lambda item: (item.fee_bps, -item.out_amount, item.price_impact_pct),
            )
        return sorted(
            quotes,
            key=lambda item: (item.out_amount, item.out_amount_guaranteed),
            reverse=True,
        )

    @staticmethod
    def _build_recommendation(
        best: SwapVenueQuote,
        all_quotes: list[SwapVenueQuote],
        mode: str,
    ) -> str:
        if len(all_quotes) < 2:
            return f"Use {best.provider} ({best.venue}) — only live quote available."
        second = all_quotes[1]
        if mode == "lowest_fees":
            return (
                f"Lowest fees: {best.venue} via {best.provider} "
                f"({best.fee_bps:.1f} bps, {best.out_display} out). "
                f"Next: {second.venue} at {second.fee_bps:.1f} bps."
            )
        best_out = best.out_amount
        second_out = second.out_amount
        delta_bps = int(((best_out - second_out) / second_out) * 10000) if second_out > 0 else 0
        orca_hint = " Route may include Orca/Meteora pools." if "Orca" in best.route_detail else ""
        return (
            f"Best value: {best.venue} via {best.provider} "
            f"({best.out_display} out, {best.price_impact_pct:.3f}% impact)"
            f" — ~{delta_bps} bps better than {second.venue}.{orca_hint}"
        )