from __future__ import annotations

import base64
import logging
from dataclasses import dataclass
from typing import Any

from solana.rpc.async_api import AsyncClient
from solders.keypair import Keypair
from solders.message import Message
from solders.pubkey import Pubkey
from solders.system_program import TransferParams, transfer
from solders.transaction import Transaction
from spl.token.constants import TOKEN_PROGRAM_ID
from spl.token.instructions import (
    create_associated_token_account,
    get_associated_token_address,
    transfer_checked,
    TransferCheckedParams,
)

from src.services.jupiter_client import USDC_MINT
from src.services.local_signer_service import LocalSignerService
from src.services.orca_band_service import RPC_TIMEOUT_SEC, _run_async
from src.services.orca_position_opener import BroadcastResult, BuiltOrcaTransaction, OrcaPositionOpener

logger = logging.getLogger(__name__)

TRANSFER_SOL_RESERVE_LAMPORTS = 10_000_000  # 0.01 SOL left for fees on withdraw
FUND_SOL_RESERVE_LAMPORTS = 50_000_000  # 0.05 SOL left on sender when funding max


@dataclass
class WalletBalances:
    sol: float
    usdc: float
    sol_lamports: int
    usdc_micro: int


class WalletTransferService:
    """Build SOL/USDC transfers between the main wallet and hot wallet."""

    def __init__(self, settings: dict[str, Any] | None = None) -> None:
        self.settings = settings or {}
        self._opener = OrcaPositionOpener(self.settings)

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        self._opener.refresh_settings(settings)

    def fetch_balances(self, wallet: str) -> WalletBalances:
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
        return WalletBalances(
            sol=sol_lamports / 1_000_000_000,
            usdc=usdc,
            sol_lamports=sol_lamports,
            usdc_micro=usdc_micro,
        )

    def build_sol_transfer(
        self,
        *,
        from_wallet: str,
        to_wallet: str,
        lamports: int,
    ) -> BuiltOrcaTransaction:
        if lamports <= 0:
            raise ValueError("Transfer amount must be greater than zero.")
        return _run_async(
            self._build_sol_transfer_async(
                from_wallet=from_wallet,
                to_wallet=to_wallet,
                lamports=lamports,
            )
        )

    def build_usdc_transfer(
        self,
        *,
        from_wallet: str,
        to_wallet: str,
        amount_micro: int,
    ) -> BuiltOrcaTransaction:
        if amount_micro <= 0:
            raise ValueError("Transfer amount must be greater than zero.")
        return _run_async(
            self._build_usdc_transfer_async(
                from_wallet=from_wallet,
                to_wallet=to_wallet,
                amount_micro=amount_micro,
            )
        )

    def execute_transfer(self, *, keypair: Keypair, built: BuiltOrcaTransaction) -> BroadcastResult:
        signer = LocalSignerService(keypair)
        raw = signer.sign_transaction_base64(built.unsigned_tx_base64, blockhash=built.blockhash)
        return self._opener._broadcast_raw(raw, summary=built.summary)

    async def _build_sol_transfer_async(
        self,
        *,
        from_wallet: str,
        to_wallet: str,
        lamports: int,
    ) -> BuiltOrcaTransaction:
        rpc_url = str(self.settings.get("rpc_url", "https://api.mainnet-beta.solana.com"))
        owner = Pubkey.from_string(from_wallet)
        dest = Pubkey.from_string(to_wallet)
        ix = transfer(
            TransferParams(
                from_pubkey=owner,
                to_pubkey=dest,
                lamports=lamports,
            )
        )

        async with AsyncClient(rpc_url, timeout=RPC_TIMEOUT_SEC) as connection:
            blockhash_resp = await connection.get_latest_blockhash()
            blockhash = blockhash_resp.value.blockhash
            message = Message.new_with_blockhash([ix], owner, blockhash)
            tx = Transaction.new_unsigned(message)
            tx_b64 = base64.b64encode(bytes(tx)).decode("ascii")

        sol_human = lamports / 1_000_000_000
        return BuiltOrcaTransaction(
            unsigned_tx_base64=tx_b64,
            position_mint_secret=[],
            blockhash=str(blockhash),
            summary=f"Send {sol_human:.6f} SOL to {to_wallet[:8]}…",
            warnings=[],
        )

    async def _build_usdc_transfer_async(
        self,
        *,
        from_wallet: str,
        to_wallet: str,
        amount_micro: int,
    ) -> BuiltOrcaTransaction:
        rpc_url = str(self.settings.get("rpc_url", "https://api.mainnet-beta.solana.com"))
        owner = Pubkey.from_string(from_wallet)
        dest_owner = Pubkey.from_string(to_wallet)
        mint = Pubkey.from_string(USDC_MINT)
        source_ata = get_associated_token_address(owner, mint)
        dest_ata = get_associated_token_address(dest_owner, mint)
        instructions = []

        async with AsyncClient(rpc_url, timeout=RPC_TIMEOUT_SEC) as connection:
            dest_info = await connection.get_account_info(dest_ata)
            if dest_info.value is None:
                instructions.append(
                    create_associated_token_account(owner, dest_owner, mint)
                )

            instructions.append(
                transfer_checked(
                    TransferCheckedParams(
                        program_id=TOKEN_PROGRAM_ID,
                        source=source_ata,
                        mint=mint,
                        dest=dest_ata,
                        owner=owner,
                        amount=amount_micro,
                        decimals=6,
                        signers=[],
                    )
                )
            )

            blockhash_resp = await connection.get_latest_blockhash()
            blockhash = blockhash_resp.value.blockhash
            message = Message.new_with_blockhash(instructions, owner, blockhash)
            tx = Transaction.new_unsigned(message)
            tx_b64 = base64.b64encode(bytes(tx)).decode("ascii")

        usdc_human = amount_micro / 1_000_000
        return BuiltOrcaTransaction(
            unsigned_tx_base64=tx_b64,
            position_mint_secret=[],
            blockhash=str(blockhash),
            summary=f"Send {usdc_human:.2f} USDC to {to_wallet[:8]}…",
            warnings=[],
        )


def is_max_amount(raw: str) -> bool:
    return str(raw).strip().lower() in {"max", "all", "maximum"}


def parse_transfer_amount(raw: str, *, asset: str) -> int:
    """Parse user amount into lamports (SOL) or micro-USDC."""
    if is_max_amount(raw):
        raise ValueError("Use resolve_transfer_amount with wallet balances for max transfers.")
    value = float(str(raw).strip())
    if value <= 0:
        raise ValueError("Amount must be greater than zero.")
    if asset.upper() == "SOL":
        return int(value * 1_000_000_000)
    if asset.upper() == "USDC":
        return int(value * 1_000_000)
    raise ValueError(f"Unsupported asset: {asset}")


def max_withdrawable_sol_lamports(balance_lamports: int) -> int:
    return max(0, balance_lamports - TRANSFER_SOL_RESERVE_LAMPORTS)


def max_withdrawable_usdc_micro(balance_micro: int) -> int:
    return max(0, balance_micro)


def max_fundable_sol_lamports(balance_lamports: int) -> int:
    return max(0, balance_lamports - FUND_SOL_RESERVE_LAMPORTS)


def max_fundable_usdc_micro(balance_micro: int) -> int:
    return max(0, balance_micro)


def format_token_amount(asset: str, raw_units: int) -> str:
    if raw_units <= 0:
        return "0"
    if asset.upper() == "SOL":
        value = raw_units / 1_000_000_000
        return f"{value:.6f}".rstrip("0").rstrip(".")
    value = raw_units / 1_000_000
    return f"{value:.2f}".rstrip("0").rstrip(".")


def resolve_transfer_amount(
    raw: str,
    *,
    asset: str,
    balance_lamports: int,
    balance_usdc_micro: int,
    direction: str,
) -> int:
    """Resolve a user amount or max/all into raw token units."""
    asset = asset.upper()
    if is_max_amount(raw) or not str(raw).strip():
        if direction == "withdraw":
            if asset == "SOL":
                amount = max_withdrawable_sol_lamports(balance_lamports)
            else:
                amount = max_withdrawable_usdc_micro(balance_usdc_micro)
        elif direction == "fund":
            if asset == "SOL":
                amount = max_fundable_sol_lamports(balance_lamports)
            else:
                amount = max_fundable_usdc_micro(balance_usdc_micro)
        else:
            raise ValueError(f"Unknown transfer direction: {direction}")
        if amount <= 0:
            raise ValueError(f"No {asset} available to transfer after fee reserve.")
        return amount
    return parse_transfer_amount(raw, asset=asset)