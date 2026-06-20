from __future__ import annotations

import base64
import json
import logging
import os
from pathlib import Path
from typing import Any

from solders.keypair import Keypair

from src.config_store import app_data_dir

logger = logging.getLogger(__name__)

HOT_WALLET_PATH = app_data_dir() / "hot_wallet.enc"


def _derive_fernet_key(password: str, salt: bytes) -> bytes:
    from cryptography.fernet import Fernet
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.kdf.pbkdf2 import PBKDF2HMAC

    kdf = PBKDF2HMAC(
        algorithm=hashes.SHA256(),
        length=32,
        salt=salt,
        iterations=480_000,
    )
    return base64.urlsafe_b64encode(kdf.derive(password.encode("utf-8")))


def encrypt_keypair_bytes(secret: bytes, password: str) -> dict[str, str]:
    from cryptography.fernet import Fernet

    salt = os.urandom(16)
    fernet = Fernet(_derive_fernet_key(password, salt))
    token = fernet.encrypt(secret)
    return {
        "salt": base64.b64encode(salt).decode("ascii"),
        "ciphertext": base64.b64encode(token).decode("ascii"),
    }


def decrypt_keypair_bytes(payload: dict[str, str], password: str) -> bytes:
    from cryptography.fernet import Fernet, InvalidToken

    salt = base64.b64decode(payload["salt"])
    ciphertext = base64.b64decode(payload["ciphertext"])
    fernet = Fernet(_derive_fernet_key(password, salt))
    try:
        return fernet.decrypt(ciphertext)
    except InvalidToken as exc:
        raise ValueError("Wrong password or corrupted hot wallet file.") from exc


class HotWalletStore:
    """Encrypted on-disk hot wallet for unattended Orca band signing."""

    def __init__(self) -> None:
        self._keypair: Keypair | None = None

    def is_unlocked(self) -> bool:
        return self._keypair is not None

    def get_pubkey(self) -> str:
        if self._keypair is not None:
            return str(self._keypair.pubkey())
        stored = self._load_file()
        return str(stored.get("pubkey", "")).strip() if stored else ""

    def has_wallet(self) -> bool:
        return HOT_WALLET_PATH.exists()

    def lock(self) -> None:
        self._keypair = None

    def unlock(self, password: str) -> tuple[bool, str]:
        stored = self._load_file()
        if not stored:
            return False, "No hot wallet saved yet."
        try:
            secret = decrypt_keypair_bytes(stored["encrypted"], password)
            self._keypair = Keypair.from_bytes(secret)
            if str(self._keypair.pubkey()) != str(stored.get("pubkey", "")):
                self._keypair = None
                return False, "Hot wallet file does not match stored public key."
            return True, str(self._keypair.pubkey())
        except ValueError as exc:
            return False, str(exc)
        except Exception as exc:
            logger.exception("Hot wallet unlock failed")
            return False, f"Unlock failed: {exc}"

    def keypair(self) -> Keypair:
        if self._keypair is None:
            raise RuntimeError("Hot wallet is locked.")
        return self._keypair

    def generate_and_save(self, password: str) -> tuple[bool, str]:
        if not password.strip():
            return False, "Password is required."
        keypair = Keypair()
        return self._save_keypair(keypair, password)

    def import_base58_and_save(self, secret_base58: str, password: str) -> tuple[bool, str]:
        if not password.strip():
            return False, "Password is required."
        secret = secret_base58.strip()
        if not secret:
            return False, "Secret key is required."
        try:
            keypair = Keypair.from_base58_string(secret)
        except Exception as exc:
            return False, f"Invalid secret key: {exc}"
        return self._save_keypair(keypair, password)

    def delete_wallet(self) -> None:
        self.lock()
        if HOT_WALLET_PATH.exists():
            HOT_WALLET_PATH.unlink()

    def _save_keypair(self, keypair: Keypair, password: str) -> tuple[bool, str]:
        pubkey = str(keypair.pubkey())
        payload = {
            "pubkey": pubkey,
            "encrypted": encrypt_keypair_bytes(bytes(keypair), password),
        }
        HOT_WALLET_PATH.parent.mkdir(parents=True, exist_ok=True)
        with HOT_WALLET_PATH.open("w", encoding="utf-8") as handle:
            json.dump(payload, handle, indent=2)
        self._keypair = keypair
        logger.info("Hot wallet saved: %s", pubkey[:8])
        return True, pubkey

    @staticmethod
    def _load_file() -> dict[str, Any] | None:
        if not HOT_WALLET_PATH.exists():
            return None
        try:
            with HOT_WALLET_PATH.open("r", encoding="utf-8") as handle:
                data = json.load(handle)
            return data if isinstance(data, dict) else None
        except (json.JSONDecodeError, OSError):
            return None