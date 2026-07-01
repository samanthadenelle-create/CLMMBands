from __future__ import annotations

import logging
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

from solders.keypair import Keypair

from src.models import SwapComparisonResult
from src.services.hot_wallet_store import HotWalletStore
from src.services.http_utils import create_http_session
from src.services.jupiter_client import SOL_MINT, USDC_MINT
from src.services.tx_receipt import fetch_settlement
from src.services.orca_auto_state import (
    load_orca_auto_state,
    record_auto_action,
    record_rebalance_cost,
)
from src.services.orca_band_service import OrcaBandService, OrcaBandSnapshot, OrcaPositionView
from src.services.orca_position_opener import OrcaPositionOpener
from src.services.rotation_strategy_service import RotationStrategyService
from src.services.swap_comparison_service import SwapComparisonService

logger = logging.getLogger(__name__)

POST_SWAP_WAIT_SEC = 10
POST_CLOSE_WAIT_SEC = 8
# Rough fixed network cost per Solana transaction (priority fee + base), USD.
DEFAULT_GAS_USD = 0.02


def pick_rebalance_target(
    positions: list[OrcaPositionView],
    *,
    oob_only: bool,
    edge_threshold: float,
) -> tuple[OrcaPositionView | None, str]:
    """Choose which band to rebalance; OOB mode ignores edge threshold."""
    if not positions:
        return None, "No positions."

    if oob_only:
        oob = [pos for pos in positions if not pos.in_range]
        if not oob:
            in_range = sum(1 for pos in positions if pos.in_range)
            return None, f"All {in_range or len(positions)} band(s) in range — nothing to rebalance."
        return max(oob, key=lambda pos: pos.edge_pct), ""

    target = min(positions, key=lambda pos: pos.edge_pct)
    if target.edge_pct > edge_threshold:
        return None, (
            f"Band OK — nearest edge {target.edge_pct:.1f}% (threshold {edge_threshold:.1f}%)."
        )
    return target, ""


@dataclass
class AutoRebalanceResult:
    ok: bool
    action: str
    message: str
    signature: str = ""


class OrcaAutoRebalanceService:
    def __init__(
        self,
        settings: dict[str, Any],
        *,
        hot_wallet: HotWalletStore,
        orca_service: OrcaBandService | None = None,
        orca_opener: OrcaPositionOpener | None = None,
        swap_service: SwapComparisonService | None = None,
        rotation_service: RotationStrategyService | None = None,
    ) -> None:
        self.settings = settings
        self.hot_wallet = hot_wallet
        self.orca_service = orca_service or OrcaBandService(settings)
        self.orca_opener = orca_opener or OrcaPositionOpener(settings)
        self.swap_service = swap_service or SwapComparisonService(settings)
        self.rotation_service = rotation_service or RotationStrategyService(settings)
        self._receipt_session = create_http_session(proxy_url=str(settings.get("proxy_url", "")))

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        self.orca_service.refresh_settings(settings)
        self.orca_opener.refresh_settings(settings)
        self.swap_service.refresh_settings(settings)
        self.rotation_service.refresh_settings(settings)
        self._receipt_session = create_http_session(proxy_url=str(settings.get("proxy_url", "")))

    def _real_gas_usd(self, signatures: list[str], wallet: str, sol_price: float) -> float:
        """Sum the actual network fee across confirmed txs, in USD. 0.0 if unavailable."""
        rpc_url = str(self.settings.get("rpc_url", "")).strip()
        if not rpc_url or sol_price <= 0:
            return 0.0
        total_fee_sol = 0.0
        for sig in signatures:
            if not sig:
                continue
            settlement = fetch_settlement(self._receipt_session, rpc_url, sig, wallet)
            if settlement.found:
                total_fee_sol += settlement.fee_sol
        return round(total_fee_sol * sol_price, 6)

    def _maybe_rotate_skr(self, keypair: Keypair, wallet: str) -> str:
        """Sell an SKR tranche into USDC before deploying, if enabled.

        Proceeds stay in the wallet as USDC and are picked up by the band
        create/rebalance step in the same cycle.
        """
        if not bool(int(self.settings.get("skr_auto_deploy_to_band", 0) or 0)):
            return ""
        try:
            outcome = self.rotation_service.execute_tranche(
                keypair=keypair, wallet=wallet, opener=self.orca_opener
            )
        except Exception as exc:  # noqa: BLE001 - rotation is best-effort
            logger.warning("SKR auto-rotation failed: %s", exc)
            record_auto_action(action="skr_rotate_error", detail=str(exc))
            return ""
        if outcome.get("action") in {"sold_tranche", "dry_run"}:
            record_auto_action(
                action=f"skr_{outcome.get('action')}",
                signature=str(outcome.get("signature", "")),
                detail=str(outcome.get("message", "")),
            )
            if outcome.get("action") == "sold_tranche":
                time.sleep(POST_SWAP_WAIT_SEC)
        return str(outcome.get("message", ""))

    # --- guardrails -----------------------------------------------------

    def _is_live(self) -> bool:
        return bool(int(self.settings.get("orca_auto_live", 1) or 0))

    def _max_trade_usd(self) -> float:
        return float(self.settings.get("max_auto_trade_usd", 500) or 0)

    def _rebalance_edge_threshold(self) -> float:
        if bool(int(self.settings.get("orca_tight_bands", 0) or 0)):
            return float(self.settings.get("orca_tight_edge_pct", 2.0) or 2.0)
        return float(self.settings.get("rebalance_edge_pct", 5.0))

    def _rebalance_oob_only(self) -> bool:
        return bool(int(self.settings.get("orca_auto_rebalance_oob_only", 1) or 0))

    def _within_cap(self, notional_usd: float) -> tuple[bool, str]:
        cap = self._max_trade_usd()
        if cap > 0 and notional_usd > cap:
            return False, (
                f"Skipped — action notional ${notional_usd:,.2f} exceeds your "
                f"per-trade cap ${cap:,.2f}. Raise max_auto_trade_usd to allow it."
            )
        return True, ""

    # --- swap routing ---------------------------------------------------

    def _best_route(self, amount_lamports: int, wallet: str) -> SwapComparisonResult | None:
        """Compare SOL→USDC across all enabled DEXs to pick the best rate."""
        if not bool(int(self.settings.get("orca_auto_route_best_dex", 1) or 0)):
            return None
        try:
            return self.swap_service.compare(
                SOL_MINT, USDC_MINT, str(amount_lamports), taker=wallet
            )
        except Exception as exc:  # noqa: BLE001 - routing is best-effort
            logger.warning("Best-route comparison failed: %s", exc)
            return None

    @staticmethod
    def _swap_costs(comparison: SwapComparisonResult | None, notional_usd: float) -> tuple[float, float, str]:
        """Estimate (swap_fee_usd, slippage_usd, route_note) from the best quote."""
        if not comparison or not comparison.quotes:
            return 0.0, 0.0, ""
        best = comparison.quotes[0]
        fee_usd = (best.fee_bps / 10_000.0) * notional_usd
        slippage_usd = (abs(best.price_impact_pct) / 100.0) * notional_usd
        note = f"{best.provider} → {best.venue}"
        return round(fee_usd, 6), round(slippage_usd, 6), note

    # --- main cycle -----------------------------------------------------

    def run_cycle(self, keypair: Keypair) -> AutoRebalanceResult:
        wallet = str(self.hot_wallet.get_pubkey()).strip()
        if not wallet:
            return AutoRebalanceResult(False, "skip", "No hot wallet configured.")

        if not int(self.settings.get("orca_auto_rebalance_enabled", 0)):
            return AutoRebalanceResult(False, "skip", "Auto-rebalance is disabled.")

        bypass_cooldown = bool(int(self.settings.get("orca_auto_bypass_cooldown", 0) or 0))
        min_hours = float(self.settings.get("orca_auto_min_hours_between", 1))
        state = load_orca_auto_state()
        last_at = str(state.get("last_rebalance_at", "")).strip()
        if last_at and min_hours > 0 and not bypass_cooldown:
            try:
                parsed = datetime.strptime(last_at, "%Y-%m-%d %H:%M:%S UTC").replace(tzinfo=timezone.utc)
                if datetime.now(timezone.utc) < parsed + timedelta(hours=min_hours):
                    return AutoRebalanceResult(
                        False,
                        "skip",
                        f"Cooldown active — last action {last_at}.",
                    )
            except ValueError:
                pass

        # Optionally sell an SKR tranche → USDC first; proceeds get deployed below.
        self._maybe_rotate_skr(keypair, wallet)

        sol_deposit = float(self.settings.get("orca_sol_deposit", 0) or 0)
        sol_deposit_arg = sol_deposit if sol_deposit > 0 else None
        snapshot = self.orca_service.fetch_snapshot(wallet, sol_deposit=sol_deposit_arg)
        if snapshot.errors and snapshot.current_price <= 0:
            return AutoRebalanceResult(False, "error", "; ".join(snapshot.errors))

        edge_threshold = self._rebalance_edge_threshold()
        pool_positions = snapshot.positions

        if not pool_positions:
            if not snapshot.deposit_plan or snapshot.wallet_sol < 0.08:
                return AutoRebalanceResult(False, "idle", "Hot wallet has no band and insufficient SOL.")
            return self._create_band(keypair, wallet, snapshot)

        target, idle_msg = pick_rebalance_target(
            pool_positions,
            oob_only=self._rebalance_oob_only(),
            edge_threshold=edge_threshold,
        )
        if target is None:
            return AutoRebalanceResult(False, "idle", idle_msg)

        return self._rebalance_existing(keypair, wallet, snapshot, target)

    def close_position(
        self,
        keypair: Keypair,
        position: OrcaPositionView,
        *,
        reopen: bool = False,
    ) -> AutoRebalanceResult:
        """Manually close a selected band; optionally reopen on the configured primary pool."""
        wallet = str(self.hot_wallet.get_pubkey()).strip()
        if not wallet:
            return AutoRebalanceResult(False, "error", "No hot wallet configured.")
        if not position.address:
            return AutoRebalanceResult(False, "error", "Position address missing.")
        if not position.pool_address:
            return AutoRebalanceResult(False, "error", "Pool address missing for this position.")

        pool_label = position.pool_label or "band"
        notional_usd = max(position.liquidity_usd, 0.0)
        ok, cap_msg = self._within_cap(notional_usd)
        if not ok:
            return AutoRebalanceResult(False, "skip", cap_msg)

        if not self._is_live():
            action = "close_reopen_dryrun" if reopen else "close_dryrun"
            msg = (
                f"[DRY-RUN] Would close {pool_label} {position.address[:8]}… "
                f"({'then reopen band' if reopen else 'withdraw only'})."
            )
            record_auto_action(action=action, detail=msg)
            return AutoRebalanceResult(True, "dry_run", msg)

        try:
            close_result = self.orca_opener.execute_close_position(
                wallet=wallet,
                keypair=keypair,
                pool_address=position.pool_address,
                position_mint_address=position.address,
            )
            record_auto_action(
                action="manual_close",
                signature=close_result.signature,
                detail=close_result.message,
            )
            real_gas = self._real_gas_usd([close_result.signature], wallet, position.current_price)
            record_rebalance_cost(
                kind="manual_close",
                gas_usd=real_gas if real_gas > 0 else DEFAULT_GAS_USD,
                fees_harvested_usd=position.fees_usd,
                notional_usd=notional_usd,
                detail=f"Closed {pool_label} {position.address[:8]}…",
                signature=close_result.signature,
            )
            if not reopen:
                return AutoRebalanceResult(
                    True,
                    "close",
                    f"Closed {pool_label} position (~${notional_usd:,.2f}).\n\n{close_result.message}",
                    close_result.signature,
                )

            time.sleep(POST_CLOSE_WAIT_SEC)
            sol_deposit = float(self.settings.get("orca_sol_deposit", 0) or 0)
            sol_deposit_arg = sol_deposit if sol_deposit > 0 else None
            fresh = self.orca_service.fetch_snapshot(wallet, sol_deposit=sol_deposit_arg)
            created = self._create_band(keypair, wallet, fresh)
            if created.ok:
                record_auto_action(
                    action="manual_reopen",
                    signature=created.signature,
                    detail=created.message,
                )
            return AutoRebalanceResult(
                created.ok,
                "rebalance",
                f"Closed {pool_label} band.\n\n{created.message}",
                created.signature or close_result.signature,
            )
        except Exception as exc:
            logger.exception("Manual close failed")
            record_auto_action(action="manual_close_error", detail=str(exc))
            return AutoRebalanceResult(False, "error", str(exc))

    def _create_band(self, keypair: Keypair, wallet: str, snapshot: OrcaBandSnapshot) -> AutoRebalanceResult:
        plan = snapshot.deposit_plan
        band = snapshot.recommended_range
        if not plan or not band:
            return AutoRebalanceResult(False, "error", "Missing deposit plan or band range.")

        price = max(snapshot.current_price, 0.0)
        notional_usd = plan.sol_amount * price + plan.usdc_amount
        ok, cap_msg = self._within_cap(notional_usd)
        if not ok:
            record_auto_action(action="create_skip_cap", detail=cap_msg)
            return AutoRebalanceResult(False, "skip", cap_msg)

        # Dry-run: report the action without signing/broadcasting.
        if not self._is_live():
            msg = (
                f"[DRY-RUN] Would open band {band.lower_price:.2f}–{band.upper_price:.2f} "
                f"(~${notional_usd:,.2f}). {plan.note}"
            )
            record_auto_action(action="create_dryrun", detail=msg)
            return AutoRebalanceResult(True, "dry_run", msg)

        try:
            swap_route = ""
            swap_fee_usd = swap_slip_usd = 0.0
            swap_sig = ""
            if plan.needs_swap:
                swap_lamports = max(int(plan.swap_sol_amount * 1_000_000_000), 10_000_000)
                swap_usd = (swap_lamports / 1e9) * price
                comparison = self._best_route(swap_lamports, wallet)
                swap_fee_usd, swap_slip_usd, swap_route = self._swap_costs(comparison, swap_usd)
                swap_result = self.orca_opener.execute_jupiter_swap(
                    wallet=wallet,
                    keypair=keypair,
                    amount_lamports=swap_lamports,
                )
                swap_sig = swap_result.signature
                record_auto_action(
                    action="create_swap",
                    signature=swap_result.signature,
                    detail=(f"Best route: {swap_route}. " if swap_route else "") + swap_result.message,
                )
                time.sleep(POST_SWAP_WAIT_SEC)
                sol_deposit = float(self.settings.get("orca_sol_deposit", 0) or 0)
                sol_deposit_arg = sol_deposit if sol_deposit > 0 else None
                snapshot = self.orca_service.fetch_snapshot(wallet, sol_deposit=sol_deposit_arg)
                plan = snapshot.deposit_plan
                band = snapshot.recommended_range
                if not plan or not band:
                    return AutoRebalanceResult(False, "error", "Deposit plan missing after swap.")

            open_result = self.orca_opener.execute_open_position(
                wallet=wallet,
                keypair=keypair,
                pool_address=snapshot.pool_address,
                band_range=band,
                sol_lamports=plan.sol_lamports,
            )
            record_auto_action(
                action="create_open",
                signature=open_result.signature,
                detail=open_result.message,
            )
            real_gas = self._real_gas_usd([swap_sig, open_result.signature], wallet, price)
            gas_usd = real_gas if real_gas > 0 else DEFAULT_GAS_USD * (2 if plan.needs_swap else 1)
            gas_note = "real gas" if real_gas > 0 else "est. gas"
            record_rebalance_cost(
                kind="create",
                swap_fee_usd=swap_fee_usd,
                slippage_usd=swap_slip_usd,
                gas_usd=gas_usd,
                notional_usd=notional_usd,
                detail=(f"Routed {swap_route}. " if swap_route else "")
                + f"Opened band ~${notional_usd:,.2f} ({gas_note}).",
                signature=open_result.signature,
            )
            return AutoRebalanceResult(True, "create_band", open_result.message, open_result.signature)
        except Exception as exc:
            logger.exception("Auto create band failed")
            record_auto_action(action="create_error", detail=str(exc))
            return AutoRebalanceResult(False, "error", str(exc))

    def _rebalance_existing(
        self,
        keypair: Keypair,
        wallet: str,
        snapshot: OrcaBandSnapshot,
        position: OrcaPositionView,
    ) -> AutoRebalanceResult:
        if not position.address:
            return AutoRebalanceResult(False, "error", "Position address missing from Orca API.")

        notional_usd = max(position.liquidity_usd, 0.0)
        ok, cap_msg = self._within_cap(notional_usd)
        if not ok:
            record_auto_action(action="rebalance_skip_cap", detail=cap_msg)
            return AutoRebalanceResult(False, "skip", cap_msg)

        if not self._is_live():
            msg = (
                f"[DRY-RUN] Would rebalance position {position.address[:8]}… "
                f"(edge {position.edge_pct:.1f}%, ~${notional_usd:,.2f})."
            )
            record_auto_action(action="rebalance_dryrun", detail=msg)
            return AutoRebalanceResult(True, "dry_run", msg)

        try:
            close_result = self.orca_opener.execute_close_position(
                wallet=wallet,
                keypair=keypair,
                pool_address=position.pool_address or snapshot.pool_address,
                position_mint_address=position.address,
            )
            record_auto_action(
                action="rebalance_close",
                signature=close_result.signature,
                detail=close_result.message,
            )
            real_gas = self._real_gas_usd([close_result.signature], wallet, snapshot.current_price)
            record_rebalance_cost(
                kind="rebalance_close",
                gas_usd=real_gas if real_gas > 0 else DEFAULT_GAS_USD,
                fees_harvested_usd=position.fees_usd,
                notional_usd=notional_usd,
                detail=f"Closed band at edge {position.edge_pct:.1f}% "
                + ("(real gas)." if real_gas > 0 else "(est. gas)."),
                signature=close_result.signature,
            )
            time.sleep(POST_CLOSE_WAIT_SEC)

            sol_deposit = float(self.settings.get("orca_sol_deposit", 0) or 0)
            sol_deposit_arg = sol_deposit if sol_deposit > 0 else None
            fresh = self.orca_service.fetch_snapshot(wallet, sol_deposit=sol_deposit_arg)
            created = self._create_band(keypair, wallet, fresh)
            if created.ok:
                record_auto_action(
                    action="rebalance_reopen",
                    signature=created.signature,
                    detail=created.message,
                )
            return AutoRebalanceResult(
                created.ok,
                "rebalance",
                f"Closed old band (edge {position.edge_pct:.1f}%).\n\n{created.message}",
                created.signature,
            )
        except Exception as exc:
            logger.exception("Auto rebalance failed")
            record_auto_action(action="rebalance_error", detail=str(exc))
            return AutoRebalanceResult(False, "error", str(exc))
