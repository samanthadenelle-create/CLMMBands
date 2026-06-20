from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

import requests

from src.data_sources import is_source_enabled
from src.services.http_utils import create_http_session, format_api_error
from src.services.seroval_decode import build_wallet_request_body, decode_seroval_response

logger = logging.getLogger(__name__)

STAKE_API_BASE = "https://stake.solanamobile.com"
STAKE_FUNCS = {
    "userStake": "78cdbf4c268706c43b41b4e84323eb790ad6d4c8fc6ef07fa5e8f418774a7e67",
    "guardianStakes": "4eb74835670b7e44403eae377fb961dd4f2c14876e162be713b9777807d871be",
    "dailyRewards": "b4566206f8553cba7cdfb3a7571ef42038b711325abf2c27d4635fd964ff6337",
    "apy": "a7daf7ba60668b8c6ad4c5ebcc3aec512b766d769964f2077952856f6a3c8992",
}
DEFAULT_UNSTAKE_COOLDOWN_HOURS = 48
STAKE_URL = "https://stake.solanamobile.com"


@dataclass
class RewardEntry:
    date: str
    amount_skr: float


@dataclass
class SkrStakingSnapshot:
    wallet: str
    staked_skr: float
    liquid_skr: float
    withdrawable_skr: float
    unstaking_skr: float
    unstake_ready_at: str
    apy_pct: float
    guardian_name: str
    total_guardian_stake_skr: float
    total_rewards_skr: float
    estimated_annual_skr: float
    unstake_cooldown_hours: float = DEFAULT_UNSTAKE_COOLDOWN_HOURS
    recent_rewards: list[RewardEntry] = field(default_factory=list)
    source: str = "api"
    fetched_at: str = ""
    errors: list[str] = field(default_factory=list)


@dataclass
class UnstakeRecommendation:
    headline: str
    detail: str
    recommended_unstake_skr: float
    recommended_unstake_usd: float
    rotation_tranche_skr: float
    rotation_tranche_usd: float
    keep_staked_skr: float
    opportunity_cost_note: str
    orca_note: str = ""
    wallet_sol: float = 0.0
    action_steps: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


class SkrStakingService:
    def __init__(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        self.session = create_http_session(proxy_url=settings.get("proxy_url", ""))

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        self.session = create_http_session(proxy_url=settings.get("proxy_url", ""))

    def fetch_snapshot(self, wallet: str | None = None) -> SkrStakingSnapshot:
        wallet = (wallet or self.settings.get("wallet", "")).strip()
        fetched_at = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        fallback_staked = float(self.settings.get("skr_staked", 0) or self.settings.get("skr_balance", 0) or 0)
        fallback_apy = float(self.settings.get("skr_staking_apy_pct", 16.4) or 0)

        if not wallet:
            return self._fallback_snapshot(wallet, fallback_staked, fallback_apy, fetched_at, ["Wallet not set"])

        if not is_source_enabled(self.settings, "solana_mobile_stake"):
            return self._fallback_snapshot(
                wallet,
                fallback_staked,
                fallback_apy,
                fetched_at,
                ["Solana Mobile stake API disabled in Settings — using manual values."],
            )

        errors: list[str] = []
        user_body: dict[str, Any] | None = None
        guardian_body: dict[str, Any] | None = None
        rewards_body: dict[str, Any] | None = None
        cooldown_hours = DEFAULT_UNSTAKE_COOLDOWN_HOURS

        for name, fn_id in STAKE_FUNCS.items():
            try:
                decoded = self._call_server_fn(wallet, fn_id)
                if name == "userStake":
                    user_body = decoded
                elif name == "guardianStakes":
                    guardian_body = decoded
                elif name == "dailyRewards":
                    rewards_body = decoded
                elif name == "apy":
                    config = (decoded.get("result") or {}).get("config") or {}
                    cooldown_seconds = _as_float(config.get("cooldownSeconds"))
                    if cooldown_seconds > 0:
                        cooldown_hours = cooldown_seconds / 3600
            except Exception as exc:
                msg = f"{name}: {format_api_error(exc)}"
                logger.warning("SKR stake fetch failed for %s: %s", name, exc)
                errors.append(msg)

        if not user_body or not user_body.get("result"):
            if fallback_staked <= 0:
                errors.append("Could not load staking position from Solana Mobile API.")
            return self._fallback_snapshot(wallet, fallback_staked, fallback_apy, fetched_at, errors)

        result = user_body["result"]
        staked = _as_float(result.get("stakedAmountForDisplay"))
        liquid = _as_float(result.get("availableBalance"))
        withdrawable = _as_float(result.get("withdrawableAmountForDisplay"))
        unstaking = _as_float(result.get("unstakingAmount"))
        unstake_ts = int(_as_float(result.get("unstakeTimestamp")))

        guardian_name = "Solana Mobile Guardian"
        total_guardian_stake = 0.0
        if guardian_body and guardian_body.get("result"):
            stakes = guardian_body["result"].get("stakes") or []
            if stakes:
                entry = stakes[0]
                guardian = entry.get("guardian") or {}
                guardian_name = str(guardian.get("name") or guardian_name)
                stake_result = entry.get("result") or {}
                total_guardian_stake = _as_float(stake_result.get("stakedAmountForDisplay"))

        apy_pct = fallback_apy
        if guardian_body and guardian_body.get("result"):
            stakes = guardian_body["result"].get("stakes") or []
            if stakes:
                guardian = stakes[0].get("guardian") or {}
                raw_guardian_apy = _as_float(guardian.get("apy"))
                if raw_guardian_apy > 0:
                    apy_pct = raw_guardian_apy * 100 if raw_guardian_apy < 1 else raw_guardian_apy

        recent_rewards: list[RewardEntry] = []
        total_rewards = 0.0
        if rewards_body and rewards_body.get("result"):
            payload = rewards_body["result"]
            rows = payload.get("rewards") if isinstance(payload, dict) else payload
            if isinstance(rows, list):
                for row in rows:
                    if not isinstance(row, dict):
                        continue
                    amount = _as_float(
                        row.get("rewards_on_date") or row.get("amount") or row.get("reward") or row.get("value")
                    )
                    date_raw = row.get("block_date") or row.get("date") or row.get("timestamp") or ""
                    date_str = _format_reward_date(date_raw)
                    recent_rewards.append(RewardEntry(date=date_str, amount_skr=amount))
                if rows:
                    total_rewards = _as_float(rows[0].get("rewards_cumulative"))

        if recent_rewards and staked > 0:
            reward_window_days = 2.0 * len(recent_rewards[:5])
            reward_sum = sum(entry.amount_skr for entry in recent_rewards[:5])
            if reward_window_days > 0 and reward_sum > 0:
                computed_apy = (reward_sum / reward_window_days) * 365 / staked * 100
                if computed_apy > 0:
                    apy_pct = computed_apy

        estimated_annual = staked * (apy_pct / 100) if staked > 0 and apy_pct > 0 else 0.0
        unstake_ready = ""
        if unstake_ts > 0:
            ready_dt = datetime.fromtimestamp(unstake_ts, tz=timezone.utc)
            unstake_ready = ready_dt.strftime("%Y-%m-%d %H:%M UTC")

        return SkrStakingSnapshot(
            wallet=wallet,
            staked_skr=staked,
            liquid_skr=liquid,
            withdrawable_skr=withdrawable,
            unstaking_skr=unstaking,
            unstake_ready_at=unstake_ready,
            apy_pct=apy_pct,
            guardian_name=guardian_name,
            total_guardian_stake_skr=total_guardian_stake,
            total_rewards_skr=total_rewards,
            estimated_annual_skr=estimated_annual,
            unstake_cooldown_hours=cooldown_hours,
            recent_rewards=recent_rewards[:12],
            source="api",
            fetched_at=fetched_at,
            errors=errors,
        )

    def recommend_unstake(
        self,
        snapshot: SkrStakingSnapshot,
        skr_price_usd: float,
        rotation_tranche_skr: float = 0.0,
        rotation_tranche_usd: float = 0.0,
        rotation_signal: str = "",
    ) -> UnstakeRecommendation:
        pilot_usd = float(self.settings.get("rotation_pilot_usd", 500) or 500)
        tranche_pct = float(self.settings.get("rotation_tranche_pct", 5) or 5)
        wallet_sol = self._wallet_sol_balance(snapshot.wallet)

        deployable_liquid_usd = snapshot.liquid_skr * skr_price_usd if skr_price_usd > 0 else 0.0
        rotation_need_skr = rotation_tranche_skr
        rotation_need_usd = rotation_tranche_usd

        if rotation_need_skr <= 0 and skr_price_usd > 0:
            rotation_need_skr = min(
                snapshot.staked_skr * (tranche_pct / 100),
                pilot_usd / skr_price_usd,
            )
            rotation_need_usd = rotation_need_skr * skr_price_usd

        rotation_shortfall_skr = max(0.0, rotation_need_skr - snapshot.liquid_skr)
        rotation_shortfall_usd = rotation_shortfall_skr * skr_price_usd if skr_price_usd > 0 else 0.0
        sell_signal_ready = rotation_signal == "SELL_TRANCHE"

        recommended = 0.0
        if sell_signal_ready and rotation_shortfall_skr > 0:
            recommended = min(snapshot.staked_skr, rotation_shortfall_skr)

        recommended = round(recommended, 2)
        recommended_usd = recommended * skr_price_usd if skr_price_usd > 0 else 0.0
        keep_staked = max(snapshot.staked_skr - recommended, 0.0)

        daily_stake_income = snapshot.estimated_annual_skr / 365 if snapshot.estimated_annual_skr else 0
        daily_on_unstake = daily_stake_income * (recommended / snapshot.staked_skr) if snapshot.staked_skr > 0 else 0

        orca_ready = wallet_sol >= 0.7
        orca_note = (
            f"Orca pilot uses wallet SOL, not staked SKR. You have {wallet_sol:.2f} SOL — "
            + (
                "enough to open a band now (set SOL to use = 0 for auto)."
                if orca_ready
                else "add a little more SOL or set a smaller deposit in the Orca tab."
            )
        )

        warnings: list[str] = []
        if snapshot.unstaking_skr > 0:
            warnings.append(
                f"You already have {snapshot.unstaking_skr:,.2f} SKR unstaking"
                + (f" — withdrawable after {snapshot.unstake_ready_at}" if snapshot.unstake_ready_at else "")
                + "."
            )
        cooldown_hours = snapshot.unstake_cooldown_hours or DEFAULT_UNSTAKE_COOLDOWN_HOURS
        if recommended > 0:
            warnings.append(
                f"Unstaking triggers a {cooldown_hours:.0f}h cooldown before SKR returns to your wallet."
            )

        if orca_ready and not sell_signal_ready:
            headline = "Orca pilot: use your wallet SOL — no SKR unstake yet"
            detail = (
                f"{orca_note} "
                f"Rotation signal is {rotation_signal or 'not checked'} — keep SKR staked until the app says "
                f"SELL_TRANCHE. Then unstake ~{rotation_shortfall_skr:,.0f} SKR only if you still need more "
                f"liquid for the ~${rotation_need_usd:,.0f} tranche."
            )
            action_steps = [
                "1. Orca tab → Refresh Orca Data → Create Orca Band (uses your SOL; 0 = auto max).",
                f"2. Keep {snapshot.staked_skr:,.0f} SKR staked at {snapshot.apy_pct:.1f}% APY.",
                "3. SKR Strategy tab → Run Strategy Check on a schedule.",
                "4. When signal is SELL_TRANCHE, unstake only the SKR shortfall, wait 48h, then swap tranche.",
            ]
        elif sell_signal_ready and recommended > 0:
            headline = f"Sell signal on — unstake ~{recommended:,.0f} SKR for rotation tranche"
            detail = (
                f"{orca_note} "
                f"Rotation is ready (~{rotation_need_skr:,.0f} SKR / ~${rotation_need_usd:,.2f}). "
                f"You have ~{snapshot.liquid_skr:,.0f} liquid SKR; unstake ~{recommended:,.0f} more after cooldown."
            )
            action_steps = [
                f"1. Unstake ~{recommended:,.0f} SKR at {STAKE_URL} (keep ~{keep_staked:,.0f} SKR staked).",
                f"2. Wait {cooldown_hours:.0f}h, withdraw to wallet, then swap the tranche.",
                "3. Orca band is separate — funded by SOL already in your wallet.",
            ]
        elif sell_signal_ready and deployable_liquid_usd >= rotation_need_usd:
            headline = "Sell signal on — enough liquid SKR, no unstake needed"
            detail = (
                f"{orca_note} "
                f"You have ~{snapshot.liquid_skr:,.0f} liquid SKR (~${deployable_liquid_usd:,.2f}) for the "
                f"~${rotation_need_usd:,.2f} tranche."
            )
            action_steps = [
                f"1. Swap ~{rotation_need_skr:,.0f} SKR → USDC per the rotation action steps.",
                "2. Orca tab can run in parallel using your SOL balance.",
            ]
        else:
            headline = "Keep SKR staked — Orca uses SOL; rotation waits for signal"
            detail = (
                f"{orca_note} "
                f"When SELL_TRANCHE fires, you may need to unstake ~{rotation_shortfall_skr:,.0f} SKR "
                f"(beyond your {snapshot.liquid_skr:,.0f} liquid SKR) for a ~${rotation_need_usd:,.2f} tranche."
            )
            action_steps = [
                "1. Orca tab → open band with wallet SOL (no SKR unstake).",
                f"2. Leave {snapshot.staked_skr:,.0f} SKR staked until rotation signal is SELL_TRANCHE.",
                "3. Re-check Strategy tab before any unstake.",
            ]

        opportunity = (
            f"Staking earns ~{snapshot.apy_pct:.1f}% APY (~{snapshot.estimated_annual_skr:,.0f} SKR/yr, "
            f"~{daily_stake_income:,.1f} SKR/day). "
            f"Unstaking {recommended:,.0f} SKR foregoes ~{daily_on_unstake:,.1f} SKR/day while that slice is idle."
        )

        return UnstakeRecommendation(
            headline=headline,
            detail=detail,
            recommended_unstake_skr=recommended,
            recommended_unstake_usd=recommended_usd,
            rotation_tranche_skr=rotation_need_skr,
            rotation_tranche_usd=rotation_need_usd,
            keep_staked_skr=keep_staked,
            opportunity_cost_note=opportunity,
            orca_note=orca_note,
            wallet_sol=wallet_sol,
            action_steps=action_steps,
            warnings=warnings,
        )

    def _wallet_sol_balance(self, wallet: str) -> float:
        wallet = wallet.strip()
        if not wallet or not is_source_enabled(self.settings, "solana_rpc"):
            return 0.0
        try:
            from src.services.solana_client import SolanaClient

            rpc = SolanaClient(str(self.settings.get("rpc_url", "")), str(self.settings.get("proxy_url", "")))
            payload = {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "getBalance",
                "params": [wallet],
            }
            response = rpc.session.post(rpc.rpc_url, json=payload, timeout=30)
            response.raise_for_status()
            lamports = int((response.json().get("result") or {}).get("value") or 0)
            return lamports / 1_000_000_000
        except Exception as exc:
            logger.warning("Wallet SOL balance lookup failed: %s", exc)
            return 0.0

    def _call_server_fn(self, wallet: str, fn_id: str) -> dict[str, Any]:
        url = f"{STAKE_API_BASE}/_serverFn/{fn_id}"
        payload = build_wallet_request_body(wallet)
        response = self.session.post(
            url,
            json=payload,
            headers={
                "x-tsr-serverFn": "true",
                "Accept": "application/json",
                "Content-Type": "application/json",
            },
            timeout=45,
        )
        response.raise_for_status()
        raw = response.json()
        decoded = decode_seroval_response(raw)
        if isinstance(decoded, dict):
            return decoded
        return {"result": decoded}

    def _fallback_snapshot(
        self,
        wallet: str,
        staked: float,
        apy_pct: float,
        fetched_at: str,
        errors: list[str],
    ) -> SkrStakingSnapshot:
        return SkrStakingSnapshot(
            wallet=wallet,
            staked_skr=staked,
            liquid_skr=0.0,
            withdrawable_skr=0.0,
            unstaking_skr=0.0,
            unstake_ready_at="",
            apy_pct=apy_pct,
            guardian_name="Solana Mobile Guardian",
            total_guardian_stake_skr=0.0,
            total_rewards_skr=0.0,
            estimated_annual_skr=staked * (apy_pct / 100),
            unstake_cooldown_hours=DEFAULT_UNSTAKE_COOLDOWN_HOURS,
            source="settings",
            fetched_at=fetched_at,
            errors=errors,
        )


def _as_float(value: Any) -> float:
    if value is None:
        return 0.0
    if isinstance(value, bool):
        return float(value)
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(str(value).replace(",", ""))
    except (TypeError, ValueError):
        return 0.0


def _format_reward_date(raw: Any) -> str:
    if raw is None:
        return ""
    if isinstance(raw, (int, float)):
        if raw > 1_000_000_000_000:
            raw = raw / 1000
        try:
            return datetime.fromtimestamp(float(raw), tz=timezone.utc).strftime("%b %d, %Y")
        except (OSError, ValueError):
            return str(raw)
    text = str(raw)
    for fmt in ("%Y-%m-%dT%H:%M:%S.%fZ", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%d"):
        try:
            return datetime.strptime(text[:26], fmt).strftime("%b %d, %Y")
        except ValueError:
            continue
    return text