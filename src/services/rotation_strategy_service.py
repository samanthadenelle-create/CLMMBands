from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any

from src.data_sources import is_source_enabled
from src.services.jupiter_client import USDC_MINT
from src.services.kamino_client import KaminoClient
from src.services.rotation_state import load_rotation_state, save_rotation_state
from src.services.skr_price_client import SKR_MINT_DEFAULT, SkrPriceClient
from src.services.swap_comparison_service import SwapComparisonService
from src.services.units import clamp_pct, fraction_to_pct

logger = logging.getLogger(__name__)

SKR_DECIMALS = 6


@dataclass
class VaultRecommendation:
    strategy_address: str
    pair: str
    strategy_type: str
    tvl_usd: float
    apr_7d: float
    reason: str


@dataclass
class RotationEvaluation:
    signal: str
    headline: str
    detail: str
    consensus_price_usd: float
    tranche_skr: float
    tranche_usd: float
    prices: list[dict[str, Any]] = field(default_factory=list)
    vault: VaultRecommendation | None = None
    swap_note: str = ""
    action_steps: list[str] = field(default_factory=list)
    state_summary: str = ""
    fetched_at: str = ""


class RotationStrategyService:
    def __init__(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        self.price_client = SkrPriceClient(settings)
        self.swap_service = SwapComparisonService(settings)
        self.kamino = KaminoClient(
            api_key=settings.get("kamino_api_key", ""),
            proxy_url=settings.get("proxy_url", ""),
        )

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        self.price_client.refresh_session(settings)
        self.swap_service.refresh_settings(settings)
        self.kamino.refresh_session(
            api_key=settings.get("kamino_api_key", ""),
            proxy_url=settings.get("proxy_url", ""),
        )

    def evaluate(self, skr_balance: float | None = None) -> RotationEvaluation:
        state = load_rotation_state()
        mint = self.settings.get("skr_mint", SKR_MINT_DEFAULT)
        balance = skr_balance if skr_balance is not None else float(self.settings.get("skr_balance", 0))
        remaining = max(balance - float(state.get("skr_rotated", 0)), 0.0)

        snapshot = self.price_client.fetch_snapshot(mint)
        price = snapshot.consensus_usd
        self._record_price(state, price, snapshot.fetched_at)

        tranche_pct = float(self.settings.get("rotation_tranche_pct", 5))
        pilot_usd = float(self.settings.get("rotation_pilot_usd", 500))
        min_hours = float(self.settings.get("rotation_min_hours_between", 48))
        min_recovery_pct = float(self.settings.get("rotation_min_recovery_pct", 2.0))
        pause_below = float(self.settings.get("rotation_pause_below_usd", 0))
        take_profit = float(self.settings.get("rotation_take_profit_usd", 0))

        tranche_skr = remaining * (tranche_pct / 100)
        if float(self.settings.get("rotation_pilot_mode", 1)):
            pilot_skr = (pilot_usd / price) if price > 0 else 0
            tranche_skr = min(tranche_skr, pilot_skr, remaining)
        tranche_skr = max(tranche_skr, 0)
        tranche_usd = tranche_skr * price

        signal, headline, detail = self._decide_signal(
            state=state,
            price=price,
            min_hours=min_hours,
            min_recovery_pct=min_recovery_pct,
            pause_below=pause_below,
            take_profit=take_profit,
            remaining=remaining,
        )

        vault = self._recommend_vault()
        swap_note = ""
        action_steps: list[str] = []

        if signal == "SELL_TRANCHE" and tranche_skr > 0:
            amount = str(int(tranche_skr * (10**SKR_DECIMALS)))
            try:
                comparison = self.swap_service.compare(mint, USDC_MINT, amount)
                if comparison.quotes:
                    best = comparison.quotes[0]
                    swap_note = (
                        f"Best exit: {best.venue} via {best.provider} "
                        f"→ ~{best.out_display} USDC ({comparison.recommendation})"
                    )
            except Exception as exc:
                swap_note = f"Swap quote unavailable: {exc}"

            action_steps = [
                f"1. Swap ~{tranche_skr:,.0f} SKR → USDC ({swap_note or 'compare quotes in Metrics tab'})",
                f"2. Deposit USDC into Kamino vault: {vault.pair} ({vault.strategy_address})",
                "3. Click **Mark Tranche Done** in this tab to log progress (until auto-signing is enabled)",
            ]

        elif signal == "HOLD":
            action_steps = [
                "Hold SKR — conditions for a profitable tranche are not met.",
                "Keep passive yield running; re-check on next monitor cycle.",
            ]
        elif signal == "PAUSE":
            action_steps = [
                "Pause rotation — price below your floor or dumping.",
                "Wait for stabilization before next offload tranche.",
            ]
        else:
            action_steps = ["Rotation complete or no SKR remaining."]

        save_rotation_state(state)

        return RotationEvaluation(
            signal=signal,
            headline=headline,
            detail=detail,
            consensus_price_usd=price,
            tranche_skr=tranche_skr,
            tranche_usd=tranche_usd,
            prices=[
                {
                    "source": point.source,
                    "price": point.price_usd,
                    "change_24h": point.change_24h_pct,
                    "liquidity": point.liquidity_usd,
                }
                for point in snapshot.prices
            ],
            vault=vault,
            swap_note=swap_note,
            action_steps=action_steps,
            state_summary=(
                f"Tranches done: {state.get('tranches_executed', 0)} | "
                f"SKR rotated: {state.get('skr_rotated', 0):,.0f} | "
                f"Remaining: {remaining:,.0f} | "
                f"Rolling low: ${float(state.get('rolling_low_usd', 0) or 0):.6f}"
            ),
            fetched_at=snapshot.fetched_at,
        )

    def execute_tranche(self, *, keypair: Any, wallet: str, opener: Any) -> dict[str, Any]:
        """Sell one SKR tranche → USDC via the best DEX route, then journal it.

        Gated by the caller (live mode, master switch). Proceeds land in the
        wallet as USDC, which the Orca create/rebalance step then deploys into
        the SOL/USDC band — closing the SKR-stake → band loop.

        Honors ``max_auto_trade_usd`` and ``orca_auto_live`` (dry-run logs only).
        """
        mint = str(self.settings.get("skr_mint", SKR_MINT_DEFAULT))
        evaluation = self.evaluate()
        if evaluation.signal != "SELL_TRANCHE" or evaluation.tranche_skr <= 0:
            return {"ok": False, "action": "skip", "message": evaluation.headline}

        notional = evaluation.tranche_usd
        cap = float(self.settings.get("max_auto_trade_usd", 500) or 0)
        if cap > 0 and notional > cap:
            return {
                "ok": False,
                "action": "skip_cap",
                "message": f"SKR tranche ${notional:,.2f} exceeds cap ${cap:,.2f}.",
            }

        if not bool(int(self.settings.get("orca_auto_live", 1) or 0)):
            return {
                "ok": True,
                "action": "dry_run",
                "message": f"[DRY-RUN] Would sell ~{evaluation.tranche_skr:,.0f} SKR (~${notional:,.2f}) → USDC.",
            }

        amount = int(evaluation.tranche_skr * (10**SKR_DECIMALS))
        result = opener.execute_jupiter_swap(
            wallet=wallet,
            keypair=keypair,
            amount_lamports=amount,
            input_mint=mint,
            output_mint=USDC_MINT,
        )
        self.mark_tranche_executed(
            evaluation.tranche_skr,
            evaluation.consensus_price_usd,
            notional,  # USDC estimate; refined by on-chain balance next cycle
            vault_address="orca_sol_usdc_band",
            notes=f"auto SKR→USDC sale; {result.signature}",
        )
        return {
            "ok": True,
            "action": "sold_tranche",
            "message": f"Sold ~{evaluation.tranche_skr:,.0f} SKR → USDC. {result.message}",
            "signature": result.signature,
        }

    def mark_tranche_executed(
        self,
        skr_amount: float,
        price_usd: float,
        usdc_received: float,
        vault_address: str,
        notes: str = "",
    ) -> dict[str, Any]:
        state = load_rotation_state()
        state["tranches_executed"] = int(state.get("tranches_executed", 0)) + 1
        state["skr_rotated"] = float(state.get("skr_rotated", 0)) + skr_amount
        state["usdc_deployed_estimate"] = float(state.get("usdc_deployed_estimate", 0)) + usdc_received
        state["last_tranche_at"] = datetime.now(timezone.utc).isoformat()
        state["last_sell_price_usd"] = price_usd
        journal = state.get("journal", [])
        journal.append(
            {
                "at": state["last_tranche_at"],
                "skr_sold": skr_amount,
                "price_usd": price_usd,
                "usdc_received": usdc_received,
                "vault": vault_address,
                "notes": notes,
            }
        )
        state["journal"] = journal[-100:]
        save_rotation_state(state)
        return state

    def _record_price(self, state: dict[str, Any], price: float, fetched_at: str) -> None:
        if price <= 0:
            return
        low = float(state.get("rolling_low_usd", 0) or 0)
        state["rolling_low_usd"] = price if low <= 0 else min(low, price)
        history = state.get("price_history", [])
        history.append({"at": fetched_at, "price": price})
        state["price_history"] = history[-500:]

    def _decide_signal(
        self,
        state: dict[str, Any],
        price: float,
        min_hours: float,
        min_recovery_pct: float,
        pause_below: float,
        take_profit: float,
        remaining: float,
    ) -> tuple[str, str, str]:
        if remaining <= 0:
            return "DONE", "Rotation complete", "No remaining SKR to rotate."

        if price <= 0:
            return "HOLD", "Price unavailable", "Could not fetch SKR price — check VPN/network."

        if pause_below > 0 and price < pause_below:
            return (
                "PAUSE",
                "Below price floor — pause sells",
                f"SKR ${price:.6f} is below your pause floor ${pause_below:.6f}.",
            )

        last_at = state.get("last_tranche_at", "")
        if last_at:
            try:
                last_dt = datetime.fromisoformat(last_at.replace("Z", "+00:00"))
                if datetime.now(timezone.utc) - last_dt < timedelta(hours=min_hours):
                    hours_left = min_hours - (datetime.now(timezone.utc) - last_dt).total_seconds() / 3600
                    return (
                        "HOLD",
                        "Cooldown active",
                        f"Wait ~{hours_left:.0f}h before next tranche (min interval {min_hours:.0f}h).",
                    )
            except ValueError:
                pass

        rolling_low = float(state.get("rolling_low_usd", price) or price)
        recovery_pct = ((price - rolling_low) / rolling_low * 100) if rolling_low > 0 else 0

        # Global profit floor: if you've set an avg cost, never auto-sell below
        # cost_basis * (1 + min_profit%). This overrides take-profit so a stale
        # low take-profit can't sell you out at a loss.
        cost_basis = float(self.settings.get("skr_cost_basis_usd", 0) or 0)
        min_profit_pct = float(self.settings.get("skr_min_profit_pct", 0) or 0)
        good_sell = cost_basis * (1 + min_profit_pct / 100) if cost_basis > 0 else 0.0
        if good_sell > 0 and price < good_sell:
            profit_pct = (price - cost_basis) / cost_basis * 100
            return (
                "HOLD",
                "Below profit target — hold",
                f"Price ${price:.6f} is {profit_pct:+.1f}% vs avg cost ${cost_basis:.6f}; "
                f"need ≥{min_profit_pct:.0f}% (${good_sell:.6f}) before any auto-sell.",
            )

        if take_profit > 0 and price >= take_profit:
            return (
                "SELL_TRANCHE",
                "Take-profit zone — tranche ready",
                f"Price ${price:.6f} ≥ take-profit ${take_profit:.6f}.",
            )

        if recovery_pct >= min_recovery_pct:
            return (
                "SELL_TRANCHE",
                "Recovery bounce — tranche ready",
                f"Price up {recovery_pct:.1f}% from rolling low ${rolling_low:.6f}.",
            )

        change_24h = self._latest_change(state)
        if change_24h is not None and change_24h < -8:
            return (
                "PAUSE",
                "Sharp 24h drop — wait",
                f"24h change {change_24h:.1f}% — avoid selling into weakness.",
            )

        return (
            "HOLD",
            "Wait for better exit",
            f"Need ≥{min_recovery_pct:.1f}% bounce from low (currently {recovery_pct:.1f}%).",
        )

    def _latest_change(self, state: dict[str, Any]) -> float | None:
        history = state.get("price_history", [])
        if len(history) < 2:
            return None
        latest = history[-1]["price"]
        prior = history[-2]["price"]
        if prior <= 0:
            return None
        return (latest - prior) / prior * 100

    def _recommend_vault(self) -> VaultRecommendation:
        if not is_source_enabled(self.settings, "kamino_api"):
            return VaultRecommendation(
                strategy_address="",
                pair="USDC pair (Kamino API disabled)",
                strategy_type="disabled",
                tvl_usd=0,
                apr_7d=0,
                reason="Kamino API is disabled in Settings. Enable it when on VPN.",
            )

        target = self.settings.get("target_kamino_strategy", "").strip()
        if target:
            try:
                metrics = self.kamino.strategy_metrics(target)
                return VaultRecommendation(
                    strategy_address=target,
                    pair=f"{metrics.get('tokenA', '?')}/{metrics.get('tokenB', '?')}",
                    strategy_type="configured",
                    tvl_usd=float(metrics.get("totalValueLocked") or 0),
                    apr_7d=self._apr(metrics),
                    reason="Your configured target vault in Settings.",
                )
            except Exception:
                pass

        profile = str(self.settings.get("risk_profile", "conservative"))
        preferred_types = {"conservative": {"PEGGED", "STABLE"}, "balanced": {"PEGGED", "STABLE", "NON_PEGGED"}}
        allowed = preferred_types.get(profile, {"PEGGED", "STABLE"})

        try:
            strategies = self.kamino.list_strategies()
            live = {item["address"]: item for item in strategies}
            response = self.kamino.session.get(
                "https://api.kamino.finance/strategies/metrics",
                params={"env": "mainnet-beta", "status": "LIVE"},
                timeout=45,
            )
            response.raise_for_status()
            best: VaultRecommendation | None = None
            for metrics in response.json():
                address = metrics.get("strategy", "")
                meta = live.get(address, {})
                stype = meta.get("type", "")
                if stype not in allowed:
                    continue
                pair = f"{metrics.get('tokenA', '')}/{metrics.get('tokenB', '')}"
                if "USDC" not in pair:
                    continue
                candidate = VaultRecommendation(
                    strategy_address=address,
                    pair=pair,
                    strategy_type=stype,
                    tvl_usd=float(metrics.get("totalValueLocked") or 0),
                    apr_7d=self._apr(metrics),
                    reason=f"Auto-picked {stype} USDC vault for conservative deployment.",
                )
                if best is None or candidate.tvl_usd > best.tvl_usd:
                    best = candidate
            if best:
                return best
        except Exception as exc:
            logger.warning("Vault recommendation failed: %s", exc)

        return VaultRecommendation(
            strategy_address="",
            pair="USDC pair (set target in Settings)",
            strategy_type="unknown",
            tvl_usd=0,
            apr_7d=0,
            reason="Connect VPN and refresh, or set target_kamino_strategy in Settings.",
        )

    @staticmethod
    def _apr(metrics: dict[str, Any]) -> float:
        # Kamino apr7d is a decimal fraction (0.12 == 12%).
        return clamp_pct(fraction_to_pct(metrics.get("kaminoApy", {}).get("vault", {}).get("apr7d")))