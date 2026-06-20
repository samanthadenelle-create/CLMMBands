from __future__ import annotations

from typing import Any

_CONSTANTS: dict[int, Any] = {
    0: None,
    1: None,
    2: True,
    3: False,
    4: -0.0,
    5: float("inf"),
    6: float("-inf"),
    7: float("nan"),
}


def build_wallet_request_body(wallet_address: str) -> dict[str, Any]:
    return {
        "t": {
            "t": 10,
            "i": 0,
            "p": {
                "k": ["data"],
                "v": [
                    {
                        "t": 10,
                        "i": 1,
                        "p": {
                            "k": ["walletAddress"],
                            "v": [{"t": 1, "s": wallet_address}],
                        },
                        "o": 0,
                    }
                ],
            },
            "o": 0,
        },
        "f": 63,
        "m": [],
    }


def decode_seroval_node(node: Any, refs: dict[int, Any] | None = None) -> Any:
    if node is None or not isinstance(node, dict):
        return node
    if refs is None:
        refs = {}

    node_type = node.get("t")
    if node_type == 0:
        return node.get("s", 0)
    if node_type == 1:
        return node.get("s", "")
    if node_type == 2:
        return _CONSTANTS.get(int(node.get("s", 0)))
    if node_type == 4:
        return refs.get(int(node.get("s", -1)))
    if node_type == 9:
        return [decode_seroval_node(item, refs) for item in node.get("a", [])]
    if node_type == 10:
        obj: dict[str, Any] = {}
        ref_id = node.get("i")
        if ref_id is not None:
            refs[int(ref_id)] = obj
        payload = node.get("p") or {}
        keys = payload.get("k") or []
        values = payload.get("v") or []
        for key, value in zip(keys, values):
            obj[str(key)] = decode_seroval_node(value, refs)
        return obj
    if node_type == 11:
        return {}
    if node_type == 5:
        raw = node.get("s")
        if raw:
            from datetime import datetime

            try:
                return datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
            except ValueError:
                return raw
        return None

    if "s" in node:
        return node["s"]
    if "a" in node:
        return [decode_seroval_node(item, refs) for item in node["a"]]
    return node


def decode_seroval_response(raw: Any) -> Any:
    if isinstance(raw, dict) and "t" in raw and "f" in raw:
        return decode_seroval_node(raw["t"])
    return decode_seroval_node(raw)