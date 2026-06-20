from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from src.data_sources import is_source_enabled
from src.models import PortfolioSummary, SwapComparisonResult
from src.services.jupiter_client import USDC_MINT, JupiterClient
from src.services.llm_client import LlmClient
from src.services.solana_client import SolanaClient
from src.services.swap_comparison_service import SwapComparisonService
from src.services.units import clamp_pct, fraction_to_pct

logger = logging.getLogger(__name__)

SKR_MINT_DEFAULT = "SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3"
SKR_DECIMALS = 6


@dataclass
class AdvisorContext:
    wallet: str
    risk_profile: str
    skr_balance: float
    skr_usd_value: float | None
    skr_price_impact_pct: float | None
    portfolio: PortfolioSummary | None
    swap_comparison: SwapComparisonResult | None
    settings_snapshot: dict[str, Any] = field(default_factory=dict)


@dataclass
class AdvisorReport:
    summary: str
    skr_rotation: str
    clmm_guidance: str
    swap_guidance: str
    action_items: list[str]
    risks: str
    llm_narrative: str = ""
    generated_at: str = ""
    used_llm: bool = False


class AdvisorService:
    def __init__(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        proxy = settings.get("proxy_url", "")
        self.jupiter = JupiterClient(settings.get("jupiter_api_key", ""), proxy)
        self.solana = SolanaClient(settings.get("rpc_url", ""), proxy)
        self.swap_service = SwapComparisonService(settings)
        self.llm = LlmClient(settings)

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        proxy = settings.get("proxy_url", "")
        self.jupiter.refresh_session(settings.get("jupiter_api_key", ""), proxy)
        self.solana.rpc_url = settings.get("rpc_url", "").rstrip("/")
        self.solana.refresh_session(proxy)
        self.swap_service.refresh_settings(settings)
        self.llm.refresh_settings(settings)

    def build_context(
        self,
        wallet: str,
        portfolio: PortfolioSummary | None,
        skr_balance: float | None = None,
    ) -> AdvisorContext:
        wallet = wallet.strip()
        balance = skr_balance
        if balance is None:
            balance = float(self.settings.get("skr_balance", 0) or 0)
        skr_mint = self.settings.get("skr_mint", SKR_MINT_DEFAULT)
        if wallet and is_source_enabled(self.settings, "solana_rpc"):
            try:
                on_chain = self.solana.get_token_balance(wallet, skr_mint)
                if on_chain > 0:
                    balance = on_chain
            except Exception as exc:
                logger.warning("Wallet SKR balance lookup failed: %s", exc)
        skr_usd = None
        impact = None
        if balance > 0 and is_source_enabled(self.settings, "jupiter"):
            sample_skr = min(balance, 10_000)
            amount = str(int(sample_skr * (10**SKR_DECIMALS)))
            try:
                quote = self.jupiter.get_quote(
                    skr_mint, USDC_MINT, amount, int(self.settings.get("jupiter_slippage_bps", 50))
                )
                if quote.out_usd_value and sample_skr > 0:
                    skr_usd = (quote.out_usd_value / sample_skr) * balance
                # Jupiter priceImpactPct is a decimal fraction (0.001 == 0.1%).
                impact = clamp_pct(fraction_to_pct(quote.price_impact))
            except Exception as exc:
                logger.warning("SKR valuation failed: %s", exc)

        swap_comparison = None
        if balance > 0 and any(
            is_source_enabled(self.settings, key) for key in ("kamino_kswap", "jupiter", "raydium")
        ):
            try:
                sample = str(int(min(balance, 10_000) * (10**SKR_DECIMALS)))
                swap_comparison = self.swap_service.compare(
                    skr_mint, USDC_MINT, sample, slippage_bps=100
                )
            except Exception as exc:
                logger.warning("SKR swap comparison sample failed: %s", exc)

        return AdvisorContext(
            wallet=wallet,
            risk_profile=str(self.settings.get("risk_profile", "conservative")),
            skr_balance=balance,
            skr_usd_value=skr_usd,
            skr_price_impact_pct=impact,
            portfolio=portfolio,
            swap_comparison=swap_comparison,
            settings_snapshot={
                "band_width_pct": self.settings.get("band_width_pct"),
                "rebalance_edge_pct": self.settings.get("rebalance_edge_pct"),
                "preferred_strategy_types": self.settings.get("preferred_strategy_types"),
            },
        )

    def generate_report(self, context: AdvisorContext, use_llm: bool = True) -> AdvisorReport:
        action_items = self._action_items(context)
        report = AdvisorReport(
            summary=self._summary(context),
            skr_rotation=self._skr_rotation(context),
            clmm_guidance=self._clmm_guidance(context),
            swap_guidance=self._swap_guidance(context),
            action_items=action_items,
            risks=self._risks(),
            generated_at=datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
        )

        if use_llm and self.llm.is_configured():
            prompt = self._llm_prompt(context, report)
            narrative = self.llm.complete(prompt)
            if narrative:
                report.llm_narrative = narrative
                report.used_llm = True
        return report

    def _summary(self, ctx: AdvisorContext) -> str:
        lines = [
            f"Risk profile: {ctx.risk_profile.title()}",
            f"Wallet: {ctx.wallet or 'not set'}",
        ]
        if ctx.portfolio and ctx.portfolio.positions:
            lines.append(
                f"CLMM positions: {len(ctx.portfolio.positions)} "
                f"(${ctx.portfolio.total_value_usd:,.2f} total, "
                f"{ctx.portfolio.in_range_pct:.0f}% weighted in-range)"
            )
            lines.append(
                f"Fees harvested: ${ctx.portfolio.total_fees_usd:,.2f} | "
                f"PnL est.: ${ctx.portfolio.total_pnl_usd:,.2f}"
            )
        else:
            lines.append("CLMM positions: none detected — rotation capital can fund new allocations.")
        if ctx.skr_balance > 0:
            usd = f"${ctx.skr_usd_value:,.2f}" if ctx.skr_usd_value else "USD n/a"
            lines.append(f"SKR holdings: {ctx.skr_balance:,.0f} SKR (~{usd})")
        return "\n".join(lines)

    def _skr_rotation(self, ctx: AdvisorContext) -> str:
        if ctx.skr_balance <= 0:
            return "No SKR balance configured. Set SKR balance in Settings or hold SKR in the connected wallet."

        usd = ctx.skr_usd_value or 0.0
        impact = ctx.skr_price_impact_pct
        impact_note = (
            f"Sample (10k SKR) swap impact: ~{impact:.2f}% — re-quote each tranche at full size."
            if impact is not None
            else ""
        )

        if ctx.risk_profile == "conservative":
            targets = (
                "Suggested destination mix after rotation:\n"
                "  • 50–60% USDC — Kamino stable/PEGGED CLMM or hold USDC while planning\n"
                "  • 25–35% SOL/USDC wide-band Kamino strategy (fee income, moderate IL risk)\n"
                "  • 10–15% keep as SKR or rotate last (optional upside optionality)"
            )
            tranche_pct = 5
            weeks = 8
        elif ctx.risk_profile == "balanced":
            targets = (
                "Suggested destination mix:\n"
                "  • 40% USDC stables\n"
                "  • 40% SOL/USDC or SOL-linked Kamino band\n"
                "  • 20% diversified (JUP, mSOL/BSOL pegged, or hold SKR tranche)"
            )
            tranche_pct = 10
            weeks = 5
        else:
            targets = (
                "Aggressive profile — higher CLMM band risk acceptable:\n"
                "  • 30% USDC buffer\n"
                "  • 50% volatile/non-pegged Kamino pairs for fee APR\n"
                "  • 20% SKR until momentum confirms exit"
            )
            tranche_pct = 15
            weeks = 4

        tranche_skr = ctx.skr_balance * (tranche_pct / 100)
        lines = [
            f"You hold ~{ctx.skr_balance:,.0f} SKR (~${usd:,.0f}). {impact_note}",
            "",
            "Low-risk rotation approach: scale out in tranches, not one market sell.",
            f"  • Tranche size: ~{tranche_pct}% ({tranche_skr:,.0f} SKR) per step",
            f"  • Pace: ~{weeks} steps over several weeks (adjust to your comfort)",
            "  • Use Metrics → Compare Live Quotes before each tranche (Kamino/Jupiter/Raydium)",
            "  • Prefer high-liquidity hours; avoid stacking tranches on red candles if low risk is the goal",
            "",
            targets,
            "",
            "After each SKR→USDC/SOL swap, deploy into CLMM only when in-range % and fee-net look favorable.",
        ]
        return "\n".join(lines)

    def _clmm_guidance(self, ctx: AdvisorContext) -> str:
        if ctx.risk_profile == "conservative":
            base = (
                "Favor Kamino STABLE and PEGGED strategies (USDC/USDT, USDC/SOL wide bands).\n"
                "Target wide band width (10–20%+) to reduce rebalance frequency.\n"
                "Only add CLMM capital when 7d in-range estimate is high and fees > estimated costs."
            )
        elif ctx.risk_profile == "balanced":
            base = (
                "Mix STABLE/PEGGED with one SOL/USDC or major pair position.\n"
                "Keep band width moderate; rebalance when edge threshold hits ~5%."
            )
        else:
            base = (
                "Higher APR NON_PEGGED strategies acceptable if you accept IL risk.\n"
                "Monitor in-range % hourly; narrow bands need more active management."
            )

        if ctx.portfolio and ctx.portfolio.positions:
            weak = [p for p in ctx.portfolio.positions if not p.in_range or p.in_range_pct < 70]
            if weak:
                names = ", ".join(p.pair for p in weak[:3])
                base += f"\n\nAttention: {names} below in-range comfort — review before adding new CLMM capital."
            else:
                base += "\n\nExisting positions look in-range — good baseline for conservative fee harvesting."
        return base

    def _swap_guidance(self, ctx: AdvisorContext) -> str:
        if not ctx.swap_comparison or not ctx.swap_comparison.quotes:
            return (
                "Run Compare Live Quotes on SKR→USDC before each rotation tranche. "
                "Connect Nord VPN for Kamino router quotes."
            )
        best = ctx.swap_comparison.quotes[0]
        return (
            f"Sample SKR exit routing (10k SKR test): best venue is {best.venue} via {best.provider}.\n"
            f"{ctx.swap_comparison.recommendation}\n"
            "Re-run comparison at full tranche size before executing — impact scales with size."
        )

    def _action_items(self, ctx: AdvisorContext) -> list[str]:
        items = []
        if ctx.skr_balance > 0:
            pct = 5 if ctx.risk_profile == "conservative" else 10
            items.append(f"Plan next SKR tranche (~{pct}% = {ctx.skr_balance * pct / 100:,.0f} SKR)")
            items.append("Compare live swap quotes (SKR→USDC) on Metrics tab")
            items.append("Route proceeds to USDC buffer first, then allocate to Kamino CLMM")
        if not ctx.portfolio or not ctx.portfolio.positions:
            items.append("Research Kamino STABLE/PEGGED strategies for post-rotation deployment")
        else:
            items.append("Refresh positions; confirm fee-net positive on Metrics tab")
        items.append("Set rebalance edge alert threshold in Settings (5% for conservative)")
        if not self.llm.is_configured():
            items.append("Optional: add AI API key in Settings for deeper narrative guidance")
        return items

    @staticmethod
    def _risks() -> str:
        return (
            "This guidance is informational only — not financial advice.\n"
            "SKR is volatile; CLMM carries impermanent loss; quotes and PnL are estimates.\n"
            "Verify token mint (official Seeker SKR) before any swap. Never share private keys."
        )

    @staticmethod
    def _llm_prompt(ctx: AdvisorContext, report: AdvisorReport) -> str:
        return (
            "You are a conservative DeFi portfolio coach for a Solana user rotating SKR into "
            "lower-risk yield. Be practical, low-risk, and specific. No hype. Under 400 words.\n\n"
            f"CONTEXT:\n{report.summary}\n\n"
            f"SKR ROTATION:\n{report.skr_rotation}\n\n"
            f"CLMM:\n{report.clmm_guidance}\n\n"
            f"SWAPS:\n{report.swap_guidance}\n\n"
            "Provide: (1) prioritized 7-day plan, (2) what to avoid, (3) one clear next action."
        )