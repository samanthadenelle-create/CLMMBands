from __future__ import annotations

import logging
from typing import Any

import requests

from src.services.http_utils import apply_session_settings, create_http_session

logger = logging.getLogger(__name__)

PROVIDER_DEFAULTS = {
    "openai": {
        "base_url": "https://api.openai.com/v1",
        "model": "gpt-4o-mini",
    },
    "xai": {
        "base_url": "https://api.x.ai/v1",
        "model": "grok-2-latest",
    },
    "openrouter": {
        "base_url": "https://openrouter.ai/api/v1",
        "model": "openai/gpt-4o-mini",
    },
}


class LlmClient:
    def __init__(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        self.session = create_http_session(proxy_url=settings.get("proxy_url", ""))

    def refresh_settings(self, settings: dict[str, Any]) -> None:
        self.settings = settings
        apply_session_settings(self.session, proxy_url=settings.get("proxy_url", ""))

    def is_configured(self) -> bool:
        return bool(self.settings.get("ai_api_key", "").strip())

    def complete(self, prompt: str) -> str:
        api_key = self.settings.get("ai_api_key", "").strip()
        if not api_key:
            return ""

        provider = str(self.settings.get("ai_provider", "openai")).lower()
        defaults = PROVIDER_DEFAULTS.get(provider, PROVIDER_DEFAULTS["openai"])
        base_url = self.settings.get("ai_base_url", defaults["base_url"]).rstrip("/")
        model = self.settings.get("ai_model", defaults["model"])

        payload = {
            "model": model,
            "messages": [
                {
                    "role": "system",
                    "content": (
                        "You help with conservative Solana DeFi decisions. "
                        "Emphasize risk management, tranched exits, and fee math. "
                        "Never tell users to ape in or guarantee returns."
                    ),
                },
                {"role": "user", "content": prompt},
            ],
            "temperature": 0.3,
            "max_tokens": 800,
        }
        headers = {
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        }
        try:
            response = self.session.post(
                f"{base_url}/chat/completions",
                json=payload,
                headers=headers,
                timeout=60,
            )
            response.raise_for_status()
            data = response.json()
            return data["choices"][0]["message"]["content"].strip()
        except Exception as exc:
            logger.warning("LLM completion failed: %s", exc)
            return f"AI narrative unavailable ({exc}). Rule-based guidance above still applies."