from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any


@dataclass
class Position:
    strategy_address: str
    pair: str
    dex: str
    strategy_type: str
    shares: float
    share_price: float
    current_value_usd: float
    deposited_usd: float
    fees_harvested_usd: float
    rewards_usd: float
    pnl_usd: float
    il_estimate_usd: float
    lower_price: float
    upper_price: float
    current_price: float
    in_range: bool
    in_range_pct: float
    apr_24h: float
    apr_7d: float
    token_a: str
    token_b: str
    token_a_mint: str
    token_b_mint: str
    share_mint: str


@dataclass
class PortfolioSummary:
    wallet: str
    total_value_usd: float = 0.0
    total_fees_usd: float = 0.0
    total_rewards_usd: float = 0.0
    total_deposited_usd: float = 0.0
    total_pnl_usd: float = 0.0
    kamino_value_usd: float = 0.0
    orca_value_usd: float = 0.0
    average_apr_24h: float = 0.0
    average_apr: float = 0.0
    in_range_pct: float = 0.0
    positions: list[Position] = field(default_factory=list)
    orca_positions: list[dict[str, Any]] = field(default_factory=list)
    orca_pool_price_history_7d: list[float] = field(default_factory=list)
    fetched_at: str = ""
    errors: list[str] = field(default_factory=list)


@dataclass
class JupiterQuote:
    input_mint: str
    output_mint: str
    in_amount: str
    out_amount: str
    in_usd_value: float | None
    out_usd_value: float | None
    price_impact: float
    slippage_bps: int
    route_labels: list[str]
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass
class SwapVenueQuote:
    provider: str
    venue: str
    input_mint: str
    output_mint: str
    in_amount: int
    out_amount: int
    out_amount_guaranteed: int
    out_display: str
    in_usd_value: float | None
    out_usd_value: float | None
    price_impact_pct: float
    fee_bps: float
    route_detail: str
    is_best: bool = False
    error: str = ""
    raw: dict[str, Any] = field(default_factory=dict)


@dataclass
class SwapComparisonResult:
    input_symbol: str
    output_symbol: str
    input_amount: float
    slippage_bps: int
    quotes: list[SwapVenueQuote] = field(default_factory=list)
    best_venue: str = ""
    recommendation: str = ""
    fetched_at: str = ""
    errors: list[str] = field(default_factory=list)