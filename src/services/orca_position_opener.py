from __future__ import annotations

import asyncio
import base64
import logging
from dataclasses import dataclass
from typing import Any

import requests
from solders.hash import Hash
from solders.keypair import Keypair
from solders.pubkey import Pubkey
from solders.transaction import Transaction
from solana.rpc.async_api import AsyncClient
from spl.token.constants import TOKEN_2022_PROGRAM_ID

from src.services.http_utils import create_http_session
from src.services.jupiter_client import JUPITER_BASE, SOL_MINT, USDC_MINT
from src.services.local_signer_service import LocalSignerService
from src.services.orca_band_service import (
    DEPOSIT_BUFFER_FRACTION,
    OptimalBandRange,
    RPC_TIMEOUT_SEC,
    SOL_RESERVE_LAMPORTS,
    _run_async,
)

BROADCAST_RPC_FALLBACKS = (
    "https://rpc.ankr.com/solana",
    "https://solana-rpc.publicnode.com",
    "https://api.mainnet-beta.solana.com",
)
BROADCAST_HTTP_TIMEOUT_SEC = 20

logger = logging.getLogger(__name__)


@dataclass
class BuiltOrcaTransaction:
    unsigned_tx_base64: str
    position_mint_secret: list[int]
    blockhash: str
    summary: str
    warnings: list[str]


@dataclass
class BroadcastResult:
    ok: bool
    signature: str
    message: str


class OrcaPositionOpener:
    def __init__(self, settings: dict[str, Any] | None = None) -> None:
        self.settings = settings or {}
        self.session = create_http_session(
            api_key=str(self.settings.get("jupiter_api_key", "")),
            proxy_url=str(self.settings.get("proxy_url", "")),
        )

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        self.session = create_http_session(
            api_key=str(self.settings.get("jupiter_api_key", "")),
            proxy_url=str(self.settings.get("proxy_url", "")),
        )

    def build_open_position_tx(
        self,
        *,
        wallet: str,
        pool_address: str,
        band_range: OptimalBandRange,
        sol_lamports: int,
        liquidity: int,
        token_max_a: int,
        token_max_b: int,
    ) -> BuiltOrcaTransaction:
        return _run_async(
            self._build_open_position_tx_async(
                wallet=wallet,
                pool_address=pool_address,
                band_range=band_range,
                sol_lamports=sol_lamports,
                liquidity=liquidity,
                token_max_a=token_max_a,
                token_max_b=token_max_b,
            )
        )

    def build_jupiter_swap_tx(
        self,
        *,
        wallet: str,
        input_mint: str,
        output_mint: str,
        amount_lamports: int,
    ) -> BuiltOrcaTransaction:
        slippage_bps = int(self.settings.get("jupiter_slippage_bps", 50))
        order_resp = self.session.get(
            f"{JUPITER_BASE}/order",
            params={
                "inputMint": input_mint,
                "outputMint": output_mint,
                "amount": str(amount_lamports),
                "slippageBps": slippage_bps,
                "taker": wallet,
            },
            timeout=45,
        )
        order_resp.raise_for_status()
        order = order_resp.json()
        tx_b64 = str(order.get("transaction", "")).strip()
        if not tx_b64:
            raise ValueError("Jupiter order did not return a transaction.")

        out_amount = int(order.get("outAmount", 0) or 0)
        decimals = 6 if output_mint == USDC_MINT else 9
        out_human = out_amount / (10**decimals)
        in_human = amount_lamports / (10**9 if input_mint == SOL_MINT else 10**decimals)
        in_symbol = "SOL" if input_mint == SOL_MINT else "USDC"
        out_symbol = "USDC" if output_mint == USDC_MINT else "SOL"
        return BuiltOrcaTransaction(
            unsigned_tx_base64=tx_b64,
            position_mint_secret=[],
            blockhash="",
            summary=f"Swap {in_human:.4f} {in_symbol} → ~{out_human:.2f} {out_symbol} via Jupiter",
            warnings=[],
        )

    def finalize_and_broadcast(
        self,
        *,
        signed_tx_base64: str,
        position_mint_secret: list[int],
        blockhash: str,
    ) -> BroadcastResult:
        return self._finalize_and_broadcast_sync(
            signed_tx_base64=signed_tx_base64,
            position_mint_secret=position_mint_secret,
            blockhash=blockhash,
        )

    def execute_jupiter_swap(
        self,
        *,
        wallet: str,
        keypair: Keypair,
        amount_lamports: int,
        input_mint: str = SOL_MINT,
        output_mint: str = USDC_MINT,
    ) -> BroadcastResult:
        built = self.build_jupiter_swap_tx(
            wallet=wallet,
            input_mint=input_mint,
            output_mint=output_mint,
            amount_lamports=amount_lamports,
        )
        signer = LocalSignerService(keypair)
        raw = signer.sign_transaction_base64(built.unsigned_tx_base64)
        return self._broadcast_raw(
            raw,
            summary=built.summary,
        )

    def execute_open_position(
        self,
        *,
        wallet: str,
        keypair: Keypair,
        pool_address: str,
        band_range: OptimalBandRange,
        sol_lamports: int,
    ) -> BroadcastResult:
        built = self.build_open_position_tx(
            wallet=wallet,
            pool_address=pool_address,
            band_range=band_range,
            sol_lamports=sol_lamports,
            liquidity=0,
            token_max_a=0,
            token_max_b=0,
        )
        extra: list[Keypair] = []
        if built.position_mint_secret:
            extra.append(Keypair.from_bytes(bytes(built.position_mint_secret)))
        signer = LocalSignerService(keypair)
        raw = signer.sign_legacy_with_extra(
            built.unsigned_tx_base64,
            blockhash=built.blockhash,
            extra_signers=extra,
        )
        return self._broadcast_raw(raw, summary=built.summary)

    def execute_close_position(
        self,
        *,
        wallet: str,
        keypair: Keypair,
        pool_address: str,
        position_mint_address: str,
    ) -> BroadcastResult:
        built = _run_async(
            self._build_close_position_tx_async(
                wallet=wallet,
                pool_address=pool_address,
                position_mint_address=position_mint_address,
            )
        )
        signer = LocalSignerService(keypair)
        raw = signer.sign_transaction_base64(built.unsigned_tx_base64, blockhash=built.blockhash)
        return self._broadcast_raw(raw, summary=built.summary)

    def _broadcast_rpc_urls(self) -> list[str]:
        primary = str(self.settings.get("rpc_url", "")).strip().rstrip("/")
        urls = list(BROADCAST_RPC_FALLBACKS)
        if primary and "mainnet-beta.solana.com" not in primary:
            if primary not in urls:
                urls.insert(0, primary)
        elif primary and primary not in urls:
            urls.append(primary)
        return urls

    def _send_raw_transaction_http(self, rpc_url: str, raw: bytes) -> str:
        # Default to running preflight simulation so a transaction that would
        # fail/drain is caught by the RPC before broadcast. Only skip it if the
        # user explicitly opts in (e.g. to push through a flaky simulator).
        skip_preflight = bool(int(self.settings.get("broadcast_skip_preflight", 0) or 0))
        payload = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "sendTransaction",
            "params": [
                base64.b64encode(raw).decode("ascii"),
                {
                    "encoding": "base64",
                    "skipPreflight": skip_preflight,
                    "maxRetries": 2,
                    "preflightCommitment": "confirmed",
                },
            ],
        }
        response = self.session.post(
            rpc_url,
            json=payload,
            timeout=BROADCAST_HTTP_TIMEOUT_SEC,
        )
        response.raise_for_status()
        data = response.json()
        if "error" in data:
            err = data["error"]
            if isinstance(err, dict):
                raise RuntimeError(str(err.get("message") or err))
            raise RuntimeError(str(err))
        result = data.get("result")
        if not result:
            raise RuntimeError("RPC returned no transaction signature.")
        return str(result)

    async def _build_open_position_tx_async(
        self,
        *,
        wallet: str,
        pool_address: str,
        band_range: OptimalBandRange,
        sol_lamports: int,
        liquidity: int,
        token_max_a: int,
        token_max_b: int,
    ) -> BuiltOrcaTransaction:
        from orca_whirlpool.constants import ORCA_WHIRLPOOL_PROGRAM_ID
        from orca_whirlpool.context import WhirlpoolContext
        from orca_whirlpool.instruction import (
            IncreaseLiquidityParams,
            OpenPositionWithTokenExtensionsParams,
            WhirlpoolIx,
        )
        from orca_whirlpool.quote import IncreaseLiquidityQuoteParams, QuoteBuilder
        from orca_whirlpool.types import Percentage
        from orca_whirlpool.utils import PDAUtil, TickUtil, TokenUtil

        rpc_url = str(self.settings.get("rpc_url", "https://api.mainnet-beta.solana.com"))
        owner = Pubkey.from_string(wallet)
        pool_pubkey = Pubkey.from_string(pool_address)
        slippage_bps = int(self.settings.get("jupiter_slippage_bps", 50))
        slippage = Percentage.from_fraction(slippage_bps, 10_000)
        warnings: list[str] = []

        async with AsyncClient(rpc_url, timeout=RPC_TIMEOUT_SEC) as connection:
            ctx = WhirlpoolContext(ORCA_WHIRLPOOL_PROGRAM_ID, connection, Keypair())
            whirlpool = await ctx.fetcher.get_whirlpool(pool_pubkey)

            from solana.rpc.types import TokenAccountOpts

            sol_resp = await connection.get_balance(owner)
            wallet_sol_lamports = int(sol_resp.value or 0)
            token_resp = await connection.get_token_accounts_by_owner(
                owner,
                TokenAccountOpts(mint=whirlpool.token_mint_b),
            )
            wallet_usdc_micro = 0
            for item in token_resp.value or []:
                raw = TokenUtil.deserialize_account(item.account.data, item.account.owner)
                if raw is not None and str(raw.mint) == str(whirlpool.token_mint_b):
                    wallet_usdc_micro += int(raw.amount)

            budget_lamports = int(
                max(0, wallet_sol_lamports - SOL_RESERVE_LAMPORTS) * DEPOSIT_BUFFER_FRACTION
            )
            budget_usdc_micro = int(wallet_usdc_micro * DEPOSIT_BUFFER_FRACTION)
            if budget_lamports <= 0 or budget_usdc_micro <= 0:
                raise ValueError(
                    "Not enough SOL/USDC after fee reserve and 95% deposit buffer."
                )

            def quote_for(input_lamports: int):
                return QuoteBuilder.increase_liquidity_by_input_token(
                    IncreaseLiquidityQuoteParams(
                        input_token_mint=whirlpool.token_mint_a,
                        input_token_amount=input_lamports,
                        token_mint_a=whirlpool.token_mint_a,
                        token_mint_b=whirlpool.token_mint_b,
                        sqrt_price=whirlpool.sqrt_price,
                        tick_current_index=whirlpool.tick_current_index,
                        tick_lower_index=band_range.tick_lower,
                        tick_upper_index=band_range.tick_upper,
                        slippage_tolerance=slippage,
                    )
                )

            sol_input = min(sol_lamports, budget_lamports)
            quote = quote_for(sol_input)
            while sol_input > 10_000_000 and quote.token_max_b > budget_usdc_micro:
                sol_input = max(10_000_000, int(sol_input * DEPOSIT_BUFFER_FRACTION))
                quote = quote_for(sol_input)

            if quote.liquidity <= 0 or quote.token_max_b > budget_usdc_micro:
                raise ValueError(
                    "Not enough USDC for the Orca deposit after swap lag. "
                    "Wait a few seconds, Refresh Orca Data, then Create Orca Band again."
                )

            token_max_a = quote.token_max_a
            token_max_b = quote.token_max_b
            liquidity = int(quote.liquidity)

            token_account_a = await TokenUtil.resolve_or_create_ata(
                connection,
                owner,
                whirlpool.token_mint_a,
                token_max_a,
            )
            token_account_b = await TokenUtil.resolve_or_create_ata(
                connection,
                owner,
                whirlpool.token_mint_b,
                token_max_b,
            )

            tick_lower = band_range.tick_lower
            tick_upper = band_range.tick_upper
            tick_array_lower = PDAUtil.get_tick_array(
                ctx.program_id,
                pool_pubkey,
                TickUtil.get_start_tick_index(tick_lower, whirlpool.tick_spacing),
            ).pubkey
            tick_array_upper = PDAUtil.get_tick_array(
                ctx.program_id,
                pool_pubkey,
                TickUtil.get_start_tick_index(tick_upper, whirlpool.tick_spacing),
            ).pubkey

            for label, start_tick, tick_array_pubkey in (
                ("lower", tick_lower, tick_array_lower),
                ("upper", tick_upper, tick_array_upper),
            ):
                info = await connection.get_account_info(tick_array_pubkey)
                if info.value is None:
                    warnings.append(
                        f"Tick array for {label} band may need initialization ({start_tick}). "
                        "If the transaction fails, try a slightly narrower range."
                    )

            position_mint = Keypair()
            position_ata = TokenUtil.derive_ata(
                owner, position_mint.pubkey(), TOKEN_2022_PROGRAM_ID
            )
            position_pda = PDAUtil.get_position(ctx.program_id, position_mint.pubkey())

            instructions: list[Any] = []
            for ata_ix in (
                token_account_a.instruction,
                token_account_b.instruction,
            ):
                instructions.extend(ata_ix.instructions)

            open_ix = WhirlpoolIx.open_position_with_token_extensions(
                ctx.program_id,
                OpenPositionWithTokenExtensionsParams(
                    whirlpool=pool_pubkey,
                    tick_lower_index=tick_lower,
                    tick_upper_index=tick_upper,
                    position_pda=position_pda,
                    position_mint=position_mint.pubkey(),
                    position_token_account=position_ata,
                    funder=owner,
                    owner=owner,
                    with_token_metadata_extension=True,
                ),
            )
            instructions.extend(open_ix.instructions)

            increase_ix = WhirlpoolIx.increase_liquidity(
                ctx.program_id,
                IncreaseLiquidityParams(
                    whirlpool=pool_pubkey,
                    position=position_pda.pubkey,
                    position_token_account=position_ata,
                    position_authority=owner,
                    liquidity_amount=liquidity,
                    token_max_a=token_max_a,
                    token_max_b=token_max_b,
                    token_owner_account_a=token_account_a.pubkey,
                    token_owner_account_b=token_account_b.pubkey,
                    token_vault_a=whirlpool.token_vault_a,
                    token_vault_b=whirlpool.token_vault_b,
                    tick_array_lower=tick_array_lower,
                    tick_array_upper=tick_array_upper,
                ),
            )
            instructions.extend(increase_ix.instructions)

            blockhash_resp = await connection.get_latest_blockhash()
            blockhash = blockhash_resp.value.blockhash

            from solders.message import Message

            message = Message.new_with_blockhash(instructions, owner, blockhash)
            tx = Transaction.new_unsigned(message)
            tx.partial_sign([position_mint], blockhash)
            tx_b64 = base64.b64encode(bytes(tx)).decode("ascii")

        summary = (
            f"Open Orca SOL/USDC band {band_range.lower_price:.2f}–{band_range.upper_price:.2f} "
            f"with ~{sol_input / 1e9:.4f} SOL + ~{quote.token_est_b / 1e6:.2f} USDC "
            f"({int(DEPOSIT_BUFFER_FRACTION * 100)}% buffer)"
        )
        return BuiltOrcaTransaction(
            unsigned_tx_base64=tx_b64,
            position_mint_secret=list(bytes(position_mint)),
            blockhash=str(blockhash),
            summary=summary,
            warnings=warnings,
        )

    async def _build_close_position_tx_async(
        self,
        *,
        wallet: str,
        pool_address: str,
        position_mint_address: str,
    ) -> BuiltOrcaTransaction:
        from orca_whirlpool.constants import ORCA_WHIRLPOOL_PROGRAM_ID
        from orca_whirlpool.context import WhirlpoolContext
        from orca_whirlpool.instruction import (
            ClosePositionWithTokenExtensionsParams,
            CollectFeesParams,
            DecreaseLiquidityParams,
            UpdateFeesAndRewardsParams,
            WhirlpoolIx,
        )
        from orca_whirlpool.quote import DecreaseLiquidityQuoteParams, QuoteBuilder
        from orca_whirlpool.types import Percentage
        from orca_whirlpool.utils import PDAUtil, TickUtil, TokenUtil

        rpc_url = str(self.settings.get("rpc_url", "https://api.mainnet-beta.solana.com"))
        owner = Pubkey.from_string(wallet)
        pool_pubkey = Pubkey.from_string(pool_address)
        position_mint = Pubkey.from_string(position_mint_address)
        slippage_bps = int(self.settings.get("jupiter_slippage_bps", 50))
        slippage = Percentage.from_fraction(slippage_bps, 10_000)

        async with AsyncClient(rpc_url, timeout=RPC_TIMEOUT_SEC) as connection:
            ctx = WhirlpoolContext(ORCA_WHIRLPOOL_PROGRAM_ID, connection, Keypair())
            whirlpool = await ctx.fetcher.get_whirlpool(pool_pubkey)
            position_pda = PDAUtil.get_position(ctx.program_id, position_mint)
            position = await ctx.fetcher.get_position(position_pda.pubkey)
            if position is None or position.liquidity <= 0:
                raise ValueError("Orca position is empty or not found on-chain.")

            tick_lower = position.tick_lower_index
            tick_upper = position.tick_upper_index
            tick_array_lower = PDAUtil.get_tick_array(
                ctx.program_id,
                pool_pubkey,
                TickUtil.get_start_tick_index(tick_lower, whirlpool.tick_spacing),
            ).pubkey
            tick_array_upper = PDAUtil.get_tick_array(
                ctx.program_id,
                pool_pubkey,
                TickUtil.get_start_tick_index(tick_upper, whirlpool.tick_spacing),
            ).pubkey

            decrease_quote = QuoteBuilder.decrease_liquidity_by_liquidity(
                DecreaseLiquidityQuoteParams(
                    liquidity=position.liquidity,
                    tick_current_index=whirlpool.tick_current_index,
                    sqrt_price=whirlpool.sqrt_price,
                    tick_lower_index=tick_lower,
                    tick_upper_index=tick_upper,
                    slippage_tolerance=slippage,
                )
            )

            token_account_a = await TokenUtil.resolve_or_create_ata(
                connection, owner, whirlpool.token_mint_a, 0
            )
            token_account_b = await TokenUtil.resolve_or_create_ata(
                connection, owner, whirlpool.token_mint_b, 0
            )
            position_ata = TokenUtil.derive_ata(owner, position_mint, TOKEN_2022_PROGRAM_ID)

            instructions: list[Any] = []
            for ata_ix in (token_account_a.instruction, token_account_b.instruction):
                instructions.extend(ata_ix.instructions)

            update_ix = WhirlpoolIx.update_fees_and_rewards(
                ctx.program_id,
                UpdateFeesAndRewardsParams(
                    whirlpool=pool_pubkey,
                    position=position_pda.pubkey,
                    tick_array_lower=tick_array_lower,
                    tick_array_upper=tick_array_upper,
                ),
            )
            instructions.extend(update_ix.instructions)

            decrease_ix = WhirlpoolIx.decrease_liquidity(
                ctx.program_id,
                DecreaseLiquidityParams(
                    whirlpool=pool_pubkey,
                    position=position_pda.pubkey,
                    position_token_account=position_ata,
                    position_authority=owner,
                    liquidity_amount=position.liquidity,
                    token_min_a=decrease_quote.token_min_a,
                    token_min_b=decrease_quote.token_min_b,
                    token_owner_account_a=token_account_a.pubkey,
                    token_owner_account_b=token_account_b.pubkey,
                    token_vault_a=whirlpool.token_vault_a,
                    token_vault_b=whirlpool.token_vault_b,
                    tick_array_lower=tick_array_lower,
                    tick_array_upper=tick_array_upper,
                ),
            )
            instructions.extend(decrease_ix.instructions)

            collect_ix = WhirlpoolIx.collect_fees(
                ctx.program_id,
                CollectFeesParams(
                    whirlpool=pool_pubkey,
                    position=position_pda.pubkey,
                    position_token_account=position_ata,
                    position_authority=owner,
                    token_owner_account_a=token_account_a.pubkey,
                    token_owner_account_b=token_account_b.pubkey,
                    token_vault_a=whirlpool.token_vault_a,
                    token_vault_b=whirlpool.token_vault_b,
                ),
            )
            instructions.extend(collect_ix.instructions)

            close_ix = WhirlpoolIx.close_position_with_token_extensions(
                ctx.program_id,
                ClosePositionWithTokenExtensionsParams(
                    position_authority=owner,
                    receiver=owner,
                    position=position_pda.pubkey,
                    position_mint=position_mint,
                    position_token_account=position_ata,
                ),
            )
            instructions.extend(close_ix.instructions)

            blockhash_resp = await connection.get_latest_blockhash()
            blockhash = blockhash_resp.value.blockhash
            from solders.message import Message

            message = Message.new_with_blockhash(instructions, owner, blockhash)
            tx = Transaction.new_unsigned(message)
            tx_b64 = base64.b64encode(bytes(tx)).decode("ascii")

        summary = (
            f"Close Orca position {position_mint_address[:8]}… "
            f"(~{decrease_quote.token_est_a / 1e9:.4f} SOL + "
            f"~{decrease_quote.token_est_b / 1e6:.2f} USDC)"
        )
        return BuiltOrcaTransaction(
            unsigned_tx_base64=tx_b64,
            position_mint_secret=[],
            blockhash=str(blockhash),
            summary=summary,
            warnings=[],
        )

    def _broadcast_raw(self, raw: bytes, *, summary: str) -> BroadcastResult:
        errors: list[str] = []
        signature = ""
        for rpc_url in self._broadcast_rpc_urls():
            try:
                signature = self._send_raw_transaction_http(rpc_url, raw)
                if signature:
                    break
            except Exception as exc:
                logger.warning("Broadcast via %s failed: %s", rpc_url, exc)
                errors.append(f"{rpc_url}: {exc}")

        if not signature:
            detail = "\n".join(errors) if errors else "No RPC endpoints available."
            raise RuntimeError(f"Could not broadcast transaction.\n\n{detail}")

        explorer = f"https://solscan.io/tx/{signature}"
        return BroadcastResult(
            ok=True,
            signature=signature,
            message=f"{summary}\n\nTransaction sent.\n\nSignature:\n{signature}\n\nSolscan:\n{explorer}",
        )

    @staticmethod
    def _is_versioned_tx(raw: bytes) -> bool:
        return len(raw) > 0 and (raw[0] & 0x80) != 0

    def _finalize_and_broadcast_sync(
        self,
        *,
        signed_tx_base64: str,
        position_mint_secret: list[int],
        blockhash: str,
    ) -> BroadcastResult:
        raw = base64.b64decode(signed_tx_base64)

        if position_mint_secret:
            if self._is_versioned_tx(raw):
                raise ValueError(
                    "Orca open-position transactions must be legacy format; "
                    "got a versioned transaction."
                )
            tx = Transaction.from_bytes(raw)
            mint = Keypair.from_bytes(bytes(position_mint_secret))
            bh = Hash.from_string(blockhash) if blockhash else None
            if bh is not None:
                tx.partial_sign([mint], bh)
            raw = bytes(tx)

        return self._broadcast_raw(raw, summary="Transaction sent")