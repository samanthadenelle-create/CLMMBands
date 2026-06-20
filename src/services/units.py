"""Deterministic unit conversions.

Previously several modules guessed whether an API returned a percent or a
fraction with heuristics like ``value * 100 if value < 5 else value``. Those
guesses are wrong for any real value that crosses the threshold (e.g. a genuine
4.8% APR returned as ``4.8`` became 480%). These helpers encode the documented
unit of each upstream field instead of guessing.
"""

from __future__ import annotations


def _coerce(value: object, default: float = 0.0) -> float:
    try:
        return float(value)  # type: ignore[arg-type]
    except (TypeError, ValueError):
        return default


def fraction_to_pct(value: object) -> float:
    """Convert a fractional rate (0.12 == 12%) to a percentage (12.0).

    Use for fields documented as decimal fractions, e.g. Kamino ``apr7d`` and
    Jupiter ``priceImpactPct``.
    """
    return _coerce(value) * 100.0


def already_pct(value: object) -> float:
    """Pass through a value that is already a percentage (0.5 == 0.5%).

    Use for fields documented in percent, e.g. the Raydium trade API
    ``priceImpactPct``.
    """
    return _coerce(value)


def bps_to_pct(value: object) -> float:
    """Convert basis points (100 bps == 1%) to a percentage."""
    return _coerce(value) / 100.0


def clamp_pct(value: float, *, low: float = -100.0, high: float = 10_000.0) -> float:
    """Guard against absurd normalized values poisoning downstream signals."""
    return max(low, min(high, value))
