from __future__ import annotations

import logging
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any

from src.data_sources import is_source_enabled
from src.services.jupiter_client import SOL_MINT, USDC_MINT
from src.services.skr_price_client import SKR_MINT_DEFAULT, SkrPriceClient
from src.services.wallet_transfer_service import WalletTransferService

logger = logging.getLogger(__name__)


@dataclass
class WalletCapitalRow:
    wallet: str
    role: str
    label: str
    sol: float = 0.0
    usdc: float = 0.0
    skr_liquid: float = 0.0
    skr_staked: float = 0.0
    lp_deployed_usd: float = 0.0
    sol_price_usd: float = 0.0
    skr_price_usd: float = 0.0

    def sol_usd(self) -> float:
        return self.sol * self.sol_price_usd if self.sol_price_usd > 0 else 0.0

    def skr_liquid_usd(self) -> float:
        return self.skr_liquid * self.skr_price_usd if self.skr_price_usd > 0 else 0.0

    def skr_staked_usd(self) -> float:
        return self.skr_staked * self.skr_price_usd if self.skr_price_usd > 0 else 0.0

    def wallet_liquid_usd(self) -> float:
        return self.sol_usd() + self.usdc + self.skr_liquid_usd()

    def idle_usd(self) -> float:
        """Capital sitting in the wallet, not deployed to Orca LP."""
        return max(0.0, self.wallet_liquid_usd())

    def deployed_usd(self) -> float:
        return max(0.0, self.lp_deployed_usd)

    def total_usd(self) -> float:
        return self.wallet_liquid_usd() + self.deployed_usd() + self.skr_staked_usd()

    def utilization_pct(self) -> float:
        liquid_total = self.wallet_liquid_usd() + self.deployed_usd()
        if liquid_total <= 0:
            return 100.0 if self.deployed_usd() > 0 else 0.0
        return (self.deployed_usd() / liquid_total) * 100.0


@dataclass
class CapitalOverview:
    main: WalletCapitalRow
    hot: WalletCapitalRow
    fetched_at: str = ""
    errors: list[str] = field(default_factory=list)

    def total_idle_usd(self) -> float:
        return self.main.idle_usd() + self.hot.idle_usd()

    def total_deployed_usd(self) -> float:
        return self.hot.deployed_usd()

    def capital_hint(self) -> str:
        main_usdc = self.main.usdc
        main_skr = self.main.skr_liquid
        hot_idle = self.hot.idle_usd()
        hints: list[str] = []
        if main_usdc >= 25 and main_skr < 1000:
            hints.append(
                f"Main wallet has ${main_usdc:,.0f} USDC with little liquid SKR — "
                "SKR may have been sold; fund hot wallet to deploy."
            )
        elif main_usdc >= 25:
            hints.append(f"${main_usdc:,.0f} USDC on main wallet ready to fund Orca bands.")
        if hot_idle >= 25:
            hints.append(f"${hot_idle:,.0f} idle on hot wallet — create or widen a band to utilize it.")
        if self.hot.deployed_usd() <= 0 and self.hot.wallet_liquid_usd() > 50:
            hints.append("Hot wallet funded but no LP band open yet.")
        return "  ".join(hints) if hints else "Capital looks deployed — refresh after trades to update."


class WalletCapitalService:
    def __init__(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        self.transfer_service = WalletTransferService(settings)
        self.price_client = SkrPriceClient(settings)

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        self.transfer_service.refresh_settings(settings)
        self.price_client.refresh_session(settings)

    def fetch(
        self,
        main_wallet: str,
        hot_wallet: str = "",
        *,
        hot_lp_usd: float = 0.0,
        sol_price_usd: float = 0.0,
    ) -> CapitalOverview:
        main_wallet = main_wallet.strip()
        hot_wallet = hot_wallet.strip()
        skr_mint = str(self.settings.get("skr_mint", SKR_MINT_DEFAULT)).strip()
        sol_price = sol_price_usd or self._resolve_sol_price()
        skr_price = self._resolve_skr_price()
        errors: list[str] = []

        main_row = WalletCapitalRow(
            wallet=main_wallet,
            role="main",
            label="Main Wallet",
            sol_price_usd=sol_price,
            skr_price_usd=skr_price,
        )
        hot_row = WalletCapitalRow(
            wallet=hot_wallet,
            role="hot",
            label="Hot Wallet",
            lp_deployed_usd=hot_lp_usd,
            sol_price_usd=sol_price,
            skr_price_usd=skr_price,
        )

        if main_wallet:
            self._fill_wallet_balances(main_row, skr_mint, errors)
            self._fill_main_staked_skr(main_row, errors)
        else:
            errors.append("Main wallet not set — connect wallet in header.")

        if hot_wallet:
            self._fill_wallet_balances(hot_row, skr_mint, errors)
        else:
            hot_row.label = "Hot Wallet (not set up)"

        return CapitalOverview(
            main=main_row,
            hot=hot_row,
            fetched_at=datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
            errors=errors,
        )

    def _resolve_sol_price(self) -> float:
        try:
            from src.services.orca_band_service import OrcaBandService

            pool_addr = str(self.settings.get("orca_sol_usdc_pool", "")).strip()
            if pool_addr and is_source_enabled(self.settings, "orca_api"):
                pool = OrcaBandService(self.settings)._fetch_pool(pool_addr)
                price = float(pool.get("price") or 0)
                if price > 0:
                    return price
        except Exception as exc:  # noqa: BLE001
            logger.debug("SOL price from Orca failed: %s", exc)

        if is_source_enabled(self.settings, "jupiter"):
            try:
                from src.services.jupiter_client import JupiterClient

                client = JupiterClient(
                    api_key=str(self.settings.get("jupiter_api_key", "")),
                    proxy_url=str(self.settings.get("proxy_url", "")),
                )
                quote = client.get_quote(
                    SOL_MINT,
                    USDC_MINT,
                    "1000000000",
                    slippage_bps=int(self.settings.get("jupiter_slippage_bps", 50)),
                )
                out_usd = float(quote.out_usd_value or 0)
                if out_usd > 0:
                    return out_usd
            except Exception as exc:  # noqa: BLE001
                logger.debug("SOL price from Jupiter failed: %s", exc)
        return 0.0

    def _resolve_skr_price(self) -> float:
        try:
            snap = self.price_client.fetch_snapshot()
            if snap.consensus_usd > 0:
                return snap.consensus_usd
        except Exception as exc:  # noqa: BLE001
            logger.debug("SKR price fetch failed: %s", exc)
        return 0.0

    def _fill_wallet_balances(self, row: WalletCapitalRow, skr_mint: str, errors: list[str]) -> None:
        if not is_source_enabled(self.settings, "solana_rpc"):
            errors.append(f"{row.label}: Solana RPC disabled in Settings.")
            return
        try:
            balances = self.transfer_service.fetch_balances(row.wallet)
            row.sol = balances.sol
            row.usdc = balances.usdc
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{row.label} SOL/USDC: {exc}")
        if skr_mint:
            try:
                from src.services.solana_client import SolanaClient

                client = SolanaClient(
                    str(self.settings.get("rpc_url", "https://api.mainnet-beta.solana.com")),
                    str(self.settings.get("proxy_url", "")),
                )
                row.skr_liquid = client.get_token_balance(row.wallet, skr_mint)
            except Exception as exc:  # noqa: BLE001
                errors.append(f"{row.label} SKR: {exc}")

    def _fill_main_staked_skr(self, row: WalletCapitalRow, errors: list[str]) -> None:
        try:
            from src.services.skr_staking_service import SkrStakingService

            snap = SkrStakingService(self.settings).fetch_snapshot(row.wallet)
            row.skr_staked = float(snap.staked_skr or 0)
            errors.extend(snap.errors)
        except Exception as exc:  # noqa: BLE001
            row.skr_staked = float(self.settings.get("skr_staked", 0) or 0)
            errors.append(f"Staked SKR fallback: {exc}")