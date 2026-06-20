from __future__ import annotations

import base64

from solders.hash import Hash
from solders.keypair import Keypair
from solders.transaction import Transaction, VersionedTransaction


class LocalSignerService:
    """Sign Solana transactions with an in-memory hot wallet keypair."""

    def __init__(self, keypair: Keypair) -> None:
        self._keypair = keypair

    @property
    def pubkey(self) -> str:
        return str(self._keypair.pubkey())

    @staticmethod
    def is_versioned_tx(raw: bytes) -> bool:
        return len(raw) > 0 and (raw[0] & 0x80) != 0

    def sign_transaction_base64(self, unsigned_tx_base64: str, *, blockhash: str = "") -> bytes:
        raw = base64.b64decode(unsigned_tx_base64)
        if self.is_versioned_tx(raw):
            tx = VersionedTransaction.from_bytes(raw)
            signature = self._keypair.sign_message(bytes(tx.message))
            return bytes(VersionedTransaction.populate(tx.message, [signature]))

        tx = Transaction.from_bytes(raw)
        bh = Hash.from_string(blockhash) if blockhash else tx.message.recent_blockhash
        tx.sign([self._keypair], bh)
        return bytes(tx)

    def sign_legacy_with_extra(
        self,
        unsigned_tx_base64: str,
        *,
        blockhash: str,
        extra_signers: list[Keypair],
    ) -> bytes:
        raw = base64.b64decode(unsigned_tx_base64)
        if self.is_versioned_tx(raw):
            raise ValueError("Expected legacy transaction.")
        tx = Transaction.from_bytes(raw)
        bh = Hash.from_string(blockhash) if blockhash else tx.message.recent_blockhash
        tx.partial_sign(extra_signers + [self._keypair], bh)
        return bytes(tx)