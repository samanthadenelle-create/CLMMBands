from __future__ import annotations

import json
import logging
import sys
import threading
import uuid
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from urllib.parse import parse_qs, urlparse

from src.config_store import app_data_dir

logger = logging.getLogger(__name__)

SIGN_TIMEOUT_MS = 300_000


def bridge_asset_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys._MEIPASS) / "wallet_bridge"
    return Path(__file__).resolve().parent.parent / "wallet_bridge"


class WalletConnectService:
    """Local browser bridge for Phantom / WalletConnect (Reown) wallet sessions."""

    def __init__(self, settings: dict[str, Any] | None = None) -> None:
        self.settings = settings or {}
        self._session_path = app_data_dir() / "wallet_session.json"
        self._session = self._load_session()
        self._httpd: ThreadingHTTPServer | None = None
        self._server_thread: threading.Thread | None = None
        self._port = 0
        self._lock = threading.Lock()
        self._pending_sign: dict[str, Any] | None = None
        self._sign_result: dict[str, Any] | None = None

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings

    def _load_session(self) -> dict[str, Any]:
        if not self._session_path.exists():
            return {}
        try:
            with self._session_path.open("r", encoding="utf-8") as handle:
                data = json.load(handle)
            return data if isinstance(data, dict) else {}
        except (json.JSONDecodeError, OSError):
            return {}

    def _save_session(self, session: dict[str, Any]) -> None:
        with self._session_path.open("w", encoding="utf-8") as handle:
            json.dump(session, handle, indent=2)
        self._session = session

    def is_connected(self) -> bool:
        return bool(self.get_pubkey())

    def get_pubkey(self) -> str:
        return str(self._session.get("pubkey", "")).strip()

    def get_wallet_name(self) -> str:
        return str(self._session.get("wallet_name", "")).strip()

    def get_connected_at(self) -> str:
        return str(self._session.get("connected_at", "")).strip()

    def disconnect(self) -> None:
        self._save_session({})
        logger.info("Wallet disconnected")

    def clear_sign_state(self) -> None:
        with self._lock:
            self._pending_sign = None
            self._sign_result = None

    def start_sign_flow(
        self,
        *,
        unsigned_tx_base64: str,
        summary: str,
        position_mint_secret: list[int] | None = None,
        blockhash: str = "",
        expected_wallet: str = "",
    ) -> tuple[bool, str, str]:
        """Open browser for wallet transaction approval. Returns ok, message, request_id."""
        if not self.is_connected():
            return False, "Connect wallet first.", ""

        wallet = expected_wallet.strip() or self.get_pubkey()
        if not wallet:
            return False, "No wallet address configured.", ""

        request_id = uuid.uuid4().hex
        with self._lock:
            self._pending_sign = {
                "id": request_id,
                "unsigned_tx_base64": unsigned_tx_base64,
                "summary": summary,
                "expected_wallet": wallet,
                "wallet_name": self.get_wallet_name(),
                "position_mint_secret": position_mint_secret or [],
                "blockhash": blockhash,
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
            self._sign_result = None

        try:
            self.stop_server()
            handler = self._build_handler(str(self.settings.get("reown_project_id", "")).strip())
            self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
            self._port = int(self._httpd.server_address[1])
            self._server_thread = threading.Thread(
                target=self._httpd.serve_forever,
                daemon=True,
                name="wallet-bridge",
            )
            self._server_thread.start()
        except OSError as exc:
            logger.exception("Failed to start wallet bridge for signing")
            return False, f"Could not start local sign server: {exc}", request_id

        url = f"http://127.0.0.1:{self._port}/?mode=sign&requestId={request_id}"
        webbrowser.open(url)
        return (
            True,
            f"{url}\n\nApprove the transaction in your wallet, then return to the dashboard.",
            request_id,
        )

    def get_sign_result(self, request_id: str) -> dict[str, Any] | None:
        with self._lock:
            if not self._sign_result:
                return None
            if self._sign_result.get("id") != request_id:
                return None
            return dict(self._sign_result)

    def get_pending_sign(self, request_id: str) -> dict[str, Any] | None:
        with self._lock:
            if not self._pending_sign:
                return None
            if self._pending_sign.get("id") != request_id:
                return None
            return {
                "id": self._pending_sign["id"],
                "unsigned_tx_base64": self._pending_sign["unsigned_tx_base64"],
                "summary": self._pending_sign.get("summary", ""),
                "expected_wallet": self._pending_sign.get("expected_wallet", ""),
                "wallet_name": self._pending_sign.get("wallet_name", ""),
            }

    def start_connect_flow(self) -> tuple[bool, str]:
        project_id = str(self.settings.get("reown_project_id", "")).strip()

        try:
            self.stop_server()
            handler = self._build_handler(project_id)
            self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), handler)
            self._port = int(self._httpd.server_address[1])
            self._server_thread = threading.Thread(
                target=self._httpd.serve_forever,
                daemon=True,
                name="wallet-bridge",
            )
            self._server_thread.start()
        except OSError as exc:
            logger.exception("Failed to start wallet bridge")
            return False, f"Could not start local connect server: {exc}"

        expected_wallet = self.get_pubkey().strip() or str(self.settings.get("wallet", "")).strip()
        query_parts: list[str] = []
        if project_id:
            query_parts.append(f"projectId={project_id}")
        if expected_wallet:
            query_parts.append(f"expectedWallet={expected_wallet}")
        url = f"http://127.0.0.1:{self._port}/"
        if query_parts:
            url = f"{url}?{'&'.join(query_parts)}"
        webbrowser.open(url)
        hint = (
            "Use Jupiter Wallet or Phantom on the page."
            if not project_id
            else "Use Jupiter, Phantom, or WalletConnect on the page."
        )
        return True, f"{url}\n\n{hint}"

    def get_server_port(self) -> int:
        return int(self._port or 0)

    def stop_server(self) -> None:
        if self._httpd is not None:
            try:
                self._httpd.shutdown()
                self._httpd.server_close()
            except Exception:
                pass
            self._httpd = None
            self._server_thread = None
            self._port = 0

    def schedule_stop_server(self, delay_seconds: float = 90.0) -> None:
        """Keep the sign tab reachable briefly after broadcast completes."""

        def _stop() -> None:
            self.stop_server()

        timer = threading.Timer(delay_seconds, _stop)
        timer.daemon = True
        timer.start()

    def _build_handler(self, project_id: str) -> type[BaseHTTPRequestHandler]:
        service = self
        bridge_dir = bridge_asset_dir()

        class WalletBridgeHandler(BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:
                logger.debug("wallet-bridge: " + format, *args)

            def _send_json(self, payload: dict[str, Any], status: int = 200) -> None:
                body = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Access-Control-Allow-Origin", "*")
                self.end_headers()
                self.wfile.write(body)

            def _send_bytes(
                self,
                data: bytes,
                content_type: str,
                status: int = 200,
            ) -> None:
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_OPTIONS(self) -> None:
                self.send_response(204)
                self.send_header("Access-Control-Allow-Origin", "*")
                self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
                self.send_header("Access-Control-Allow-Headers", "Content-Type")
                self.end_headers()

            def do_GET(self) -> None:
                parsed = urlparse(self.path)
                route = parsed.path

                if route in {"/", "/index.html"}:
                    index_path = bridge_dir / "index.html"
                    if not index_path.exists():
                        self._send_json({"error": "connect page missing"}, status=500)
                        return
                    html = index_path.read_text(encoding="utf-8")
                    query = parse_qs(parsed.query)
                    pid = query.get("projectId", [project_id])[0]
                    html = html.replace("{{PROJECT_ID}}", pid)
                    self._send_bytes(html.encode("utf-8"), "text/html; charset=utf-8")
                    return

                if route == "/connect.js":
                    script_path = bridge_dir / "connect.js"
                    if not script_path.exists():
                        self._send_json({"error": "connect script missing"}, status=500)
                        return
                    self._send_bytes(
                        script_path.read_bytes(),
                        "application/javascript; charset=utf-8",
                    )
                    return

                if route.startswith("/vendor/"):
                    vendor_name = route.removeprefix("/vendor/").split("/", 1)[0]
                    if not vendor_name or vendor_name != Path(vendor_name).name:
                        self._send_json({"error": "invalid vendor path"}, status=400)
                        return
                    vendor_path = bridge_dir / "vendor" / vendor_name
                    if not vendor_path.is_file():
                        self._send_json({"error": "vendor asset missing"}, status=404)
                        return
                    self._send_bytes(
                        vendor_path.read_bytes(),
                        "application/javascript; charset=utf-8",
                    )
                    return

                if route == "/api/status":
                    self._send_json(
                        {
                            "connected": service.is_connected(),
                            "pubkey": service.get_pubkey(),
                            "wallet_name": service.get_wallet_name(),
                            "connected_at": service.get_connected_at(),
                        }
                    )
                    return

                if route == "/api/pending-sign":
                    query = parse_qs(parsed.query)
                    request_id = query.get("requestId", [""])[0].strip()
                    pending = service.get_pending_sign(request_id)
                    if not pending:
                        self._send_json({"error": "no pending sign request"}, status=404)
                        return
                    self._send_json(pending)
                    return

                self._send_json({"error": "not found"}, status=404)

            def do_POST(self) -> None:
                parsed = urlparse(self.path)
                length = int(self.headers.get("Content-Length", "0") or 0)
                raw = self.rfile.read(length) if length > 0 else b"{}"
                try:
                    payload = json.loads(raw.decode("utf-8"))
                except json.JSONDecodeError:
                    self._send_json({"error": "invalid json"}, status=400)
                    return

                if parsed.path == "/api/session":
                    pubkey = str(payload.get("pubkey", "")).strip()
                    if not pubkey:
                        self._send_json({"error": "pubkey required"}, status=400)
                        return

                    session = {
                        "pubkey": pubkey,
                        "wallet_name": str(payload.get("wallet_name", "Wallet")).strip(),
                        "connection_type": str(payload.get("connection_type", "walletconnect")).strip(),
                        "connected_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
                    }
                    with service._lock:
                        service._save_session(session)
                    logger.info("Wallet connected: %s via %s", pubkey[:8], session["wallet_name"])
                    self._send_json({"ok": True, **session})
                    return

                if parsed.path == "/api/signed-tx":
                    request_id = str(
                        payload.get("request_id") or payload.get("requestId") or ""
                    ).strip()
                    signed_tx = str(
                        payload.get("signed_tx_base64") or payload.get("signedTxBase64") or ""
                    ).strip()
                    if not request_id or not signed_tx:
                        logger.warning(
                            "signed-tx rejected: request_id=%s signed_len=%d keys=%s",
                            request_id[:8] if request_id else "(missing)",
                            len(signed_tx),
                            sorted(payload.keys()),
                        )
                        self._send_json({"error": "request_id and signed_tx_base64 required"}, status=400)
                        return

                    with service._lock:
                        pending = service._pending_sign
                        if not pending or pending.get("id") != request_id:
                            self._send_json({"error": "unknown sign request"}, status=404)
                            return
                        service._sign_result = {
                            "id": request_id,
                            "signed_tx_base64": signed_tx,
                            "position_mint_secret": pending.get("position_mint_secret", []),
                            "blockhash": pending.get("blockhash", ""),
                            "signed_at": datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC"),
                        }
                        service._pending_sign = None
                    logger.info("Wallet signed transaction for request %s", request_id[:8])
                    self._send_json({"ok": True})
                    return

                self._send_json({"error": "not found"}, status=404)

        return WalletBridgeHandler


def poll_until_connected(
    service: WalletConnectService,
    on_connected: Callable[[dict[str, Any]], None],
    on_timeout: Callable[[], None],
    *,
    interval_ms: int = 1000,
    timeout_ms: int = 180_000,
    scheduler: Callable[[int, Callable[[], None]], str],
    cancel: Callable[[str], None],
) -> str:
    """Schedule polling via Tkinter's `after` scheduler. Returns first job id."""
    elapsed_holder = {"ms": 0}
    job_holder: dict[str, str] = {}

    def tick() -> None:
        session = service._load_session()
        pubkey = str(session.get("pubkey", "")).strip()
        if pubkey:
            service._session = session
            service.stop_server()
            on_connected(session)
            return

        elapsed_holder["ms"] += interval_ms
        if elapsed_holder["ms"] >= timeout_ms:
            service.stop_server()
            on_timeout()
            return

        job_holder["id"] = scheduler(interval_ms, tick)

    job_holder["id"] = scheduler(interval_ms, tick)
    return job_holder["id"]