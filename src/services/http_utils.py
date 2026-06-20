from __future__ import annotations

from typing import Any

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

# Transient blips are common over a VPN / geo-blocked endpoints. Retry idempotent
# reads a few times with exponential backoff instead of failing a whole cycle.
RETRY_STATUSES = (429, 500, 502, 503, 504)
RETRY_TOTAL = 3
RETRY_BACKOFF = 0.6

KAMINO_VPN_HINT = (
    "Kamino API may be geo-blocked in your region. "
    "Connect Nord VPN (or your VPN) before refreshing, then try again."
)

NORD_PROXY_HINT = (
    "Optional: set a Nord SOCKS5 proxy in Settings if you use proxy mode "
    "instead of the full VPN tunnel (e.g. socks5://user:pass@host:1080)."
)


def create_http_session(
    api_key: str = "",
    proxy_url: str = "",
) -> requests.Session:
    session = requests.Session()
    session.headers.update({"Accept": "application/json", "User-Agent": "CLMM-Dashboard/1.0"})
    _mount_retries(session)
    if api_key.strip():
        session.headers["x-api-key"] = api_key.strip()
    proxy = proxy_url.strip()
    if proxy:
        session.proxies.update({"http": proxy, "https": proxy})
    return session


def _mount_retries(session: requests.Session) -> None:
    retry = Retry(
        total=RETRY_TOTAL,
        connect=RETRY_TOTAL,
        read=RETRY_TOTAL,
        backoff_factor=RETRY_BACKOFF,
        status_forcelist=RETRY_STATUSES,
        allowed_methods=frozenset({"GET", "HEAD", "OPTIONS"}),
        raise_on_status=False,
    )
    adapter = HTTPAdapter(max_retries=retry)
    session.mount("https://", adapter)
    session.mount("http://", adapter)


def apply_session_settings(
    session: requests.Session,
    api_key: str = "",
    proxy_url: str = "",
) -> None:
    if api_key.strip():
        session.headers["x-api-key"] = api_key.strip()
    elif "x-api-key" in session.headers:
        del session.headers["x-api-key"]

    proxy = proxy_url.strip()
    if proxy:
        session.proxies = {"http": proxy, "https": proxy}
    else:
        session.proxies = {}


def format_api_error(exc: Exception, service: str = "API", vpn_hint: bool = False) -> str:
    if isinstance(exc, requests.HTTPError):
        response = exc.response
        status = response.status_code if response is not None else "unknown"
        if vpn_hint and status in {403, 451, 502, 503}:
            return f"{service} request failed (HTTP {status}). {KAMINO_VPN_HINT}"
        return f"{service} request failed (HTTP {status}): {exc}"

    if isinstance(exc, requests.Timeout):
        hint = f" {KAMINO_VPN_HINT}" if vpn_hint else ""
        return f"{service} request timed out.{hint}"

    if isinstance(exc, requests.ConnectionError):
        hint = f" {KAMINO_VPN_HINT}" if vpn_hint else ""
        return f"Cannot reach {service}.{hint}"

    return f"{service} error: {exc}"


def test_kamino_reachable(session: requests.Session) -> tuple[bool, str]:
    try:
        response = session.get(
            "https://api.kamino.finance/strategies",
            params={"env": "mainnet-beta", "status": "LIVE"},
            timeout=20,
        )
        if response.status_code == 200:
            count = len(response.json())
            proxy_note = " (via proxy)" if session.proxies else " (system route / VPN)"
            return True, f"Kamino API reachable{proxy_note} — {count} LIVE strategies."
        if response.status_code in {403, 451}:
            return False, f"Kamino blocked (HTTP {response.status_code}). {KAMINO_VPN_HINT}"
        return False, f"Kamino returned HTTP {response.status_code}."
    except Exception as exc:
        return False, format_api_error(exc, service="Kamino", vpn_hint=True)