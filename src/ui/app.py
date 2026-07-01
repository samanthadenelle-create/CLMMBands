from __future__ import annotations

import logging
import threading
import tkinter as tk
from datetime import datetime, timedelta, timezone
from tkinter import messagebox, ttk
from typing import Any

import customtkinter as ctk
import matplotlib.pyplot as plt
from matplotlib.backends.backend_tkagg import FigureCanvasTkAgg
from matplotlib.figure import Figure

from src.config_store import app_data_dir, load_settings, save_settings
from src.data_sources import DATA_SOURCES, merge_enabled_sources, vpn_only_source_ids
from src.models import PortfolioSummary, Position, SwapComparisonResult
from src.services.http_utils import KAMINO_VPN_HINT, NORD_PROXY_HINT
from src.services.jupiter_client import SOL_MINT, USDC_MINT
from src.services.advisor_service import AdvisorService
from src.services.portfolio_service import PortfolioService
from src.services.rotation_strategy_service import RotationStrategyService
from src.services.skr_staking_service import SkrStakingService
from src.services.swap_comparison_service import SwapComparisonService
from src.services.wallet_connect_service import WalletConnectService, SIGN_TIMEOUT_MS
from src.services.hot_wallet_store import HotWalletStore
from src.services.orca_auto_rebalance_service import AutoRebalanceResult, OrcaAutoRebalanceService
from src.services.orca_auto_state import load_orca_auto_state, rebalance_cost_summary
from src.services.rotation_state import load_rotation_state
from src.services.orca_band_service import OrcaBandService, OrcaBandSnapshot, OrcaPositionView
from src.services.orca_position_opener import OrcaPositionOpener
from src.services.wallet_capital_service import CapitalOverview, WalletCapitalService
from src.services.wallet_transfer_service import (
    WalletTransferService,
    format_token_amount,
    resolve_transfer_amount,
)

logger = logging.getLogger(__name__)

CARD_BG = "#1b1f2a"
SECTION_BG = "#111827"
SECTION_BORDER = "#243044"
ACCENT = "#3b82f6"
SUCCESS = "#22c55e"
SUCCESS_DIM = "#14532d"
WARNING = "#f59e0b"
DANGER = "#ef4444"
DANGER_DIM = "#7f1d1d"
MUTED = "#94a3b8"
RANGE_TRACK = "#374151"


class CLMMDashboardApp(ctk.CTk):
    def __init__(self) -> None:
        super().__init__()
        self.settings = load_settings()
        ctk.set_appearance_mode(self.settings.get("theme", "dark"))
        ctk.set_default_color_theme("blue")

        self.title("CLMM Band Manager Dashboard")
        self.geometry("1280x980")
        self.minsize(1100, 820)

        self.portfolio_service = PortfolioService(self.settings)
        self.swap_service = SwapComparisonService(self.settings)
        self.advisor_service = AdvisorService(self.settings)
        self.rotation_service = RotationStrategyService(self.settings)
        self.staking_service = SkrStakingService(self.settings)
        self.wallet_service = WalletConnectService(self.settings)
        self.orca_service = OrcaBandService(self.settings)
        self.orca_opener = OrcaPositionOpener(self.settings)
        self.wallet_transfer = WalletTransferService(self.settings)
        self.wallet_capital = WalletCapitalService(self.settings)
        self.hot_wallet = HotWalletStore()
        self.orca_auto = OrcaAutoRebalanceService(self.settings, hot_wallet=self.hot_wallet)
        self.portfolio: PortfolioSummary | None = None
        self._orca_snapshot: OrcaBandSnapshot | None = None
        self._orca_position_lookup: dict[str, OrcaPositionView] = {}
        self._hot_positions_cache: list[dict[str, Any]] = []
        self._capital_overview: CapitalOverview | None = None
        self._last_sol_price_usd: float = 0.0
        self._last_rotation_eval: Any = None
        self._last_staking_snapshot: Any = None
        self._last_unstake_rec: Any = None
        self._refresh_job: str | None = None
        self._rotation_job: str | None = None
        self._refreshing = False
        self._vpn_active: bool | None = None
        self._vpn_checking = False
        self._wallet_poll_job: str | None = None
        self._wallet_poll_deadline: datetime | None = None
        self._sign_poll_job: str | None = None
        self._sign_poll_deadline: datetime | None = None
        self._sign_request_id: str = ""
        self._broadcast_timeout_job: str | None = None
        self._broadcast_hard_timeout_job: str | None = None
        self._broadcast_finished = False
        self._after_swap_open = False
        self._sign_action = "refresh_orca"
        self._orca_refreshing = False
        self._orca_refresh_timeout_job: str | None = None
        self._orca_auto_job: str | None = None
        self._orca_auto_running = False

        self._build_header()
        self._build_capital_panel()
        self._build_tabs()
        self._build_hot_positions_panel()
        self._apply_wallet_from_settings()
        self._sync_wallet_ui()
        self._schedule_auto_refresh()
        self._schedule_rotation_monitor()
        self._schedule_orca_auto_rebalance()
        self._check_kamino_on_startup()

    def _build_header(self) -> None:
        header = ctk.CTkFrame(self, fg_color="transparent")
        header.pack(fill="x", padx=20, pady=(16, 8))

        title = ctk.CTkLabel(
            header,
            text="CLMM Band Manager",
            font=ctk.CTkFont(size=24, weight="bold"),
        )
        title.pack(side="left")

        controls = ctk.CTkFrame(header, fg_color="transparent")
        controls.pack(side="right")

        self.wallet_entry = ctk.CTkEntry(
            controls,
            placeholder_text="Wallet address (paste or Connect)",
            width=280,
        )
        self.wallet_entry.pack(side="left", padx=(0, 6))

        self.connect_wallet_button = ctk.CTkButton(
            controls,
            text="Connect",
            width=88,
            command=self._connect_wallet,
            fg_color=ACCENT,
        )
        self.connect_wallet_button.pack(side="left", padx=(0, 6))

        self.disconnect_wallet_button = ctk.CTkButton(
            controls,
            text="Disconnect",
            width=96,
            command=self._disconnect_wallet,
            fg_color="#374151",
            hover_color="#4b5563",
        )

        self.vpn_button = ctk.CTkButton(
            controls,
            text="VPN …",
            width=88,
            command=self._check_vpn_status,
            fg_color="#374151",
            hover_color="#4b5563",
        )
        self.vpn_button.pack(side="left", padx=(0, 8))

        self.refresh_button = ctk.CTkButton(
            controls,
            text="Refresh",
            width=100,
            command=self.refresh_data,
        )
        self.refresh_button.pack(side="left")

        self.status_label = ctk.CTkLabel(
            self,
            text="Ready",
            text_color=MUTED,
            anchor="w",
        )
        self.status_label.pack(fill="x", padx=24, pady=(0, 8))

    def _build_capital_panel(self) -> None:
        self.capital_panel = ctk.CTkFrame(self, fg_color=CARD_BG, corner_radius=14)
        self.capital_panel.pack(fill="x", padx=20, pady=(0, 8))

        head = ctk.CTkFrame(self.capital_panel, fg_color="transparent")
        head.pack(fill="x", padx=16, pady=(12, 4))
        ctk.CTkLabel(
            head,
            text="Capital Overview",
            font=ctk.CTkFont(size=20, weight="bold"),
        ).pack(side="left")

        head_actions = ctk.CTkFrame(head, fg_color="transparent")
        head_actions.pack(side="right")
        self.capital_hot_wallet_status = ctk.CTkLabel(
            head_actions,
            text="Hot wallet: not set up",
            text_color=MUTED,
            font=ctk.CTkFont(size=12, weight="bold"),
        )
        self.capital_hot_wallet_status.pack(side="left", padx=(0, 10))
        self.capital_unlock_button = ctk.CTkButton(
            head_actions,
            text="Unlock Hot Wallet",
            width=130,
            fg_color="#166534",
            command=self._hot_wallet_unlock,
        )
        self.capital_unlock_button.pack(side="left", padx=(0, 6))
        self.capital_lock_button = ctk.CTkButton(
            head_actions,
            text="Lock",
            width=64,
            fg_color="#374151",
            command=self._hot_wallet_lock,
        )
        self.capital_idle_label = ctk.CTkLabel(
            head_actions,
            text="Idle $0.00",
            font=ctk.CTkFont(size=15, weight="bold"),
            text_color=WARNING,
        )
        self.capital_idle_label.pack(side="left", padx=(12, 0))

        self.capital_hint_label = ctk.CTkLabel(
            self.capital_panel,
            text="Refresh to load wallet balances and utilization.",
            text_color=MUTED,
            justify="left",
            anchor="w",
            wraplength=1100,
        )
        self.capital_hint_label.pack(fill="x", padx=16, pady=(0, 8))

        columns = ctk.CTkFrame(self.capital_panel, fg_color="transparent")
        columns.pack(fill="x", padx=12, pady=(0, 12))
        columns.grid_columnconfigure(0, weight=1, uniform="cap_col")
        columns.grid_columnconfigure(1, weight=1, uniform="cap_col")

        self.capital_hot_col = ctk.CTkFrame(
            columns, fg_color=SECTION_BG, corner_radius=12, border_width=1, border_color=SECTION_BORDER
        )
        self.capital_hot_col.grid(row=0, column=0, sticky="nsew", padx=(0, 6))
        self.capital_main_col = ctk.CTkFrame(
            columns, fg_color=SECTION_BG, corner_radius=12, border_width=1, border_color=SECTION_BORDER
        )
        self.capital_main_col.grid(row=0, column=1, sticky="nsew", padx=(6, 0))

        self._capital_metric_labels: dict[str, ctk.CTkLabel] = {}
        self._build_capital_column(
            self.capital_hot_col,
            "hot",
            "Hot Wallet (Orca LP)",
            (
                ("hot_sol", "SOL"),
                ("hot_usdc", "USDC"),
                ("hot_skr", "SKR"),
                ("hot_lp", "In LP bands"),
                ("hot_idle", "Idle (not deployed)"),
                ("hot_util", "Utilization"),
            ),
        )
        self._build_capital_column(
            self.capital_main_col,
            "main",
            "Main Wallet (SKR / routing)",
            (
                ("main_skr_liquid", "SKR liquid"),
                ("main_skr_staked", "SKR staked"),
                ("main_usdc", "USDC"),
                ("main_sol", "SOL"),
                ("main_idle", "Idle capital"),
                ("main_skr_usd", "SKR total ~USD"),
            ),
        )
        self._sync_capital_hot_wallet_controls()

    def _build_capital_column(
        self,
        parent: ctk.CTkFrame,
        prefix: str,
        title: str,
        metrics: tuple[tuple[str, str], ...],
    ) -> None:
        ctk.CTkLabel(
            parent,
            text=title,
            font=ctk.CTkFont(size=15, weight="bold"),
        ).pack(anchor="w", padx=14, pady=(12, 8))
        grid = ctk.CTkFrame(parent, fg_color="transparent")
        grid.pack(fill="x", padx=12, pady=(0, 12))
        for idx, (key, label) in enumerate(metrics):
            cell = ctk.CTkFrame(grid, fg_color="#0f172a", corner_radius=8)
            cell.grid(row=idx // 2, column=idx % 2, padx=4, pady=4, sticky="nsew")
            grid.grid_columnconfigure(idx % 2, weight=1)
            ctk.CTkLabel(cell, text=label, text_color=MUTED, font=ctk.CTkFont(size=11)).pack(
                anchor="w", padx=10, pady=(8, 0)
            )
            value_label = ctk.CTkLabel(
                cell,
                text="—",
                font=ctk.CTkFont(size=18, weight="bold"),
            )
            value_label.pack(anchor="w", padx=10, pady=(0, 8))
            self._capital_metric_labels[key] = value_label

        if prefix == "hot":
            self.capital_util_track = ctk.CTkFrame(parent, fg_color=RANGE_TRACK, height=8, corner_radius=4)
            self.capital_util_track.pack(fill="x", padx=14, pady=(0, 12))
            self.capital_util_track.pack_propagate(False)
            self.capital_util_fill = ctk.CTkFrame(
                self.capital_util_track, fg_color=SUCCESS, height=8, corner_radius=4
            )
            self.capital_util_fill.place(relx=0, rely=0, relwidth=0.0, relheight=1.0)

    def _format_amount(self, amount: float, symbol: str, usd: float = 0.0) -> str:
        if symbol == "USDC":
            return f"${amount:,.2f}"
        if symbol == "SKR":
            text = f"{amount:,.0f} SKR"
            if usd > 0:
                text += f"  (~${usd:,.0f})"
            return text
        if symbol == "SOL":
            text = f"{amount:,.4f} SOL"
            if usd > 0:
                text += f"  (~${usd:,.0f})"
            return text
        if symbol == "USD":
            return f"${amount:,.2f}"
        if symbol == "PCT":
            return f"{amount:.0f}%"
        return f"{amount:,.2f}"

    def _render_capital_panel(self, overview: CapitalOverview | None) -> None:
        if not hasattr(self, "capital_panel"):
            return
        if overview is None:
            for label in self._capital_metric_labels.values():
                label.configure(text="—", text_color="white")
            self.capital_idle_label.configure(text="Idle $0.00")
            self.capital_hint_label.configure(text="Refresh to load wallet balances and utilization.")
            if hasattr(self, "capital_util_fill"):
                self.capital_util_fill.place(relx=0, rely=0, relwidth=0.0, relheight=1.0)
            return

        self._capital_overview = overview
        hot = overview.hot
        main = overview.main

        self._capital_metric_labels["hot_sol"].configure(
            text=self._format_amount(hot.sol, "SOL", hot.sol_usd()),
            text_color="white",
        )
        self._capital_metric_labels["hot_usdc"].configure(
            text=self._format_amount(hot.usdc, "USDC"),
            text_color="white",
        )
        hot_skr_color = MUTED if hot.skr_liquid <= 0 else WARNING
        self._capital_metric_labels["hot_skr"].configure(
            text=self._format_amount(hot.skr_liquid, "SKR", hot.skr_liquid_usd())
            if hot.skr_liquid > 0
            else "0 SKR",
            text_color=hot_skr_color,
        )
        self._capital_metric_labels["hot_lp"].configure(
            text=self._format_amount(hot.deployed_usd(), "USD"),
            text_color=SUCCESS,
        )
        hot_idle = hot.idle_usd()
        self._capital_metric_labels["hot_idle"].configure(
            text=self._format_amount(hot_idle, "USD"),
            text_color=WARNING if hot_idle >= 20 else MUTED,
        )
        util = hot.utilization_pct()
        self._capital_metric_labels["hot_util"].configure(
            text=self._format_amount(util, "PCT"),
            text_color=SUCCESS if util >= 70 else WARNING,
        )
        if hasattr(self, "capital_util_fill"):
            fill = max(0.02, min(1.0, util / 100.0))
            fill_color = SUCCESS if util >= 70 else WARNING if util >= 40 else DANGER
            self.capital_util_fill.configure(fg_color=fill_color)
            self.capital_util_fill.place(relx=0, rely=0, relwidth=fill, relheight=1.0)

        self._capital_metric_labels["main_skr_liquid"].configure(
            text=self._format_amount(main.skr_liquid, "SKR", main.skr_liquid_usd()),
            text_color=WARNING if main.skr_liquid >= 1000 else MUTED,
        )
        self._capital_metric_labels["main_skr_staked"].configure(
            text=self._format_amount(main.skr_staked, "SKR", main.skr_staked_usd()),
            text_color=MUTED,
        )
        self._capital_metric_labels["main_usdc"].configure(
            text=self._format_amount(main.usdc, "USDC"),
            text_color=SUCCESS if main.usdc >= 25 else "white",
        )
        self._capital_metric_labels["main_sol"].configure(
            text=self._format_amount(main.sol, "SOL", main.sol_usd()),
            text_color="white",
        )
        main_idle = main.idle_usd()
        self._capital_metric_labels["main_idle"].configure(
            text=self._format_amount(main_idle, "USD"),
            text_color=WARNING if main_idle >= 50 else MUTED,
        )
        skr_total_usd = main.skr_liquid_usd() + main.skr_staked_usd()
        self._capital_metric_labels["main_skr_usd"].configure(
            text=self._format_amount(skr_total_usd, "USD") if skr_total_usd > 0 else "—",
            text_color="white",
        )

        total_idle = overview.total_idle_usd()
        self.capital_idle_label.configure(
            text=f"${total_idle:,.0f} idle across wallets",
            text_color=WARNING if total_idle >= 50 else SUCCESS,
        )
        hint = overview.capital_hint()
        if overview.errors:
            hint = f"{hint}  ({len(overview.errors)} balance warning(s))"
        self.capital_hint_label.configure(text=hint)
        self._sync_capital_hot_wallet_controls()

    def _sync_capital_hot_wallet_controls(self) -> None:
        if not hasattr(self, "capital_unlock_button"):
            return
        if not self.hot_wallet.has_wallet():
            self.capital_hot_wallet_status.configure(
                text="Hot wallet: not set up",
                text_color=MUTED,
            )
            self.capital_unlock_button.configure(state="disabled", text="Unlock Hot Wallet")
            self.capital_lock_button.pack_forget()
            return

        if self.hot_wallet.is_unlocked():
            self.capital_hot_wallet_status.configure(
                text="Hot wallet: UNLOCKED",
                text_color=SUCCESS,
            )
            self.capital_unlock_button.pack_forget()
            if not self.capital_lock_button.winfo_ismapped():
                self.capital_lock_button.pack(side="left", padx=(0, 6), before=self.capital_idle_label)
        else:
            pubkey = self.hot_wallet.get_pubkey()
            short = f"{pubkey[:6]}…{pubkey[-4:]}" if pubkey else "—"
            self.capital_hot_wallet_status.configure(
                text=f"Hot wallet: locked ({short})",
                text_color=WARNING,
            )
            if not self.capital_unlock_button.winfo_ismapped():
                self.capital_unlock_button.pack(side="left", padx=(0, 6), before=self.capital_idle_label)
            self.capital_unlock_button.configure(state="normal", text="Unlock Hot Wallet")
            self.capital_lock_button.pack_forget()

    def _fetch_capital_overview(
        self,
        *,
        hot_lp_usd: float = 0.0,
        sol_price_usd: float = 0.0,
    ) -> CapitalOverview:
        main_wallet = self.wallet_entry.get().strip() if hasattr(self, "wallet_entry") else ""
        if not main_wallet:
            main_wallet = str(self.settings.get("wallet", "")).strip()
        hot_wallet = self.hot_wallet.get_pubkey().strip()
        sol_price = sol_price_usd or self._last_sol_price_usd
        self.wallet_capital.refresh_settings(self.settings)
        return self.wallet_capital.fetch(
            main_wallet,
            hot_wallet,
            hot_lp_usd=hot_lp_usd,
            sol_price_usd=sol_price,
        )

    def _refresh_capital_async(
        self,
        *,
        hot_lp_usd: float = 0.0,
        sol_price_usd: float = 0.0,
    ) -> None:
        def worker() -> None:
            try:
                overview = self._fetch_capital_overview(
                    hot_lp_usd=hot_lp_usd,
                    sol_price_usd=sol_price_usd,
                )
                self.after(0, lambda o=overview: self._render_capital_panel(o))
            except Exception as exc:
                logger.exception("Capital overview failed")
                self.after(0, lambda e=exc: self.capital_hint_label.configure(text=f"Capital load failed: {e}"))

        threading.Thread(target=worker, daemon=True).start()

    def _build_hot_positions_panel(self) -> None:
        self.hot_positions_panel = ctk.CTkFrame(self, fg_color=CARD_BG, corner_radius=14)
        self.hot_positions_panel.pack(fill="x", padx=20, pady=(0, 14))

        head = ctk.CTkFrame(self.hot_positions_panel, fg_color="transparent")
        head.pack(fill="x", padx=16, pady=(14, 6))
        ctk.CTkLabel(
            head,
            text="Hot Wallet Positions",
            font=ctk.CTkFont(size=20, weight="bold"),
        ).pack(side="left")
        self.hot_positions_oob_badge = ctk.CTkLabel(
            head,
            text="",
            font=ctk.CTkFont(size=12, weight="bold"),
            text_color="white",
            fg_color=DANGER,
            corner_radius=8,
            width=0,
            height=24,
        )
        self.hot_positions_oob_badge.pack(side="left", padx=(10, 0))
        self.hot_positions_oob_badge.pack_forget()
        self.hot_positions_wallet_label = ctk.CTkLabel(
            head,
            text="Hot wallet not set up",
            text_color=MUTED,
            anchor="e",
        )
        self.hot_positions_wallet_label.pack(side="right", fill="x", expand=True, padx=(12, 0))

        stats = ctk.CTkFrame(self.hot_positions_panel, fg_color="transparent")
        stats.pack(fill="x", padx=16, pady=(0, 8))
        self.hot_positions_total_label = ctk.CTkLabel(
            stats,
            text="Total $0.00",
            font=ctk.CTkFont(size=26, weight="bold"),
        )
        self.hot_positions_total_label.pack(side="left", padx=(0, 24))
        self.hot_positions_in_label = ctk.CTkLabel(
            stats,
            text="0 in range",
            font=ctk.CTkFont(size=15, weight="bold"),
            text_color=SUCCESS,
        )
        self.hot_positions_in_label.pack(side="left", padx=(0, 16))
        self.hot_positions_out_label = ctk.CTkLabel(
            stats,
            text="0 out of bounds",
            font=ctk.CTkFont(size=15, weight="bold"),
            text_color=MUTED,
        )
        self.hot_positions_out_label.pack(side="left")

        self.hot_positions_cards = ctk.CTkScrollableFrame(
            self.hot_positions_panel,
            orientation="horizontal",
            height=188,
            fg_color="transparent",
            label_text="",
        )
        self.hot_positions_cards.pack(fill="x", padx=12, pady=(0, 14))
        self._render_hot_positions_panel([])

    @staticmethod
    def _price_marker_fraction(
        lower: float,
        upper: float,
        current: float,
        *,
        in_range: bool,
    ) -> float:
        if upper > lower and current > 0:
            if current <= lower:
                return 0.04
            if current >= upper:
                return 0.96
            return (current - lower) / (upper - lower)
        return 0.5 if in_range else 0.08

    def _make_visual_position_card(
        self,
        parent: ctk.CTkFrame,
        row: dict[str, Any],
        *,
        pack_side: str = "left",
    ) -> ctk.CTkFrame:
        in_range = bool(row.get("in_range"))
        lower = float(row.get("lower_price", 0) or 0)
        upper = float(row.get("upper_price", 0) or 0)
        current = float(row.get("current_price", 0) or 0)
        value_usd = float(row.get("value_usd", 0) or 0)
        edge_pct = float(row.get("edge_pct", 0) or 0)
        fees_usd = float(row.get("fees_usd", 0) or 0)
        pair = str(row.get("pair", "SOL/USDC"))
        marker = self._price_marker_fraction(lower, upper, current, in_range=in_range)

        accent = SUCCESS if in_range else DANGER
        accent_bg = SUCCESS_DIM if in_range else DANGER_DIM
        status_text = "IN RANGE" if in_range else "OUT OF BOUNDS"

        card = ctk.CTkFrame(
            parent,
            width=300,
            height=168,
            fg_color=SECTION_BG,
            corner_radius=12,
            border_width=2,
            border_color=accent,
        )
        card.pack_propagate(False)
        card.pack(side=pack_side, padx=(0, 10), pady=4)

        top = ctk.CTkFrame(card, fg_color="transparent")
        top.pack(fill="x", padx=12, pady=(10, 4))
        ctk.CTkLabel(
            top,
            text=status_text,
            font=ctk.CTkFont(size=11, weight="bold"),
            text_color="white",
            fg_color=accent,
            corner_radius=6,
            width=108,
            height=22,
        ).pack(side="left")
        ctk.CTkLabel(
            top,
            text=pair,
            font=ctk.CTkFont(size=15, weight="bold"),
        ).pack(side="right")

        ctk.CTkLabel(
            card,
            text=f"${value_usd:,.2f}",
            font=ctk.CTkFont(size=28, weight="bold"),
            text_color=accent if not in_range else "white",
        ).pack(anchor="w", padx=12, pady=(0, 6))

        track_wrap = ctk.CTkFrame(card, fg_color="transparent")
        track_wrap.pack(fill="x", padx=12, pady=(0, 4))
        track = ctk.CTkFrame(track_wrap, fg_color=RANGE_TRACK, height=10, corner_radius=5)
        track.pack(fill="x")
        track.pack_propagate(False)
        active = ctk.CTkFrame(
            track,
            fg_color=accent_bg,
            height=10,
            corner_radius=5,
        )
        active.place(relx=0, rely=0, relwidth=1.0, relheight=1.0)
        marker_size = 14
        marker_x = max(0.0, min(1.0, marker))
        dot = ctk.CTkFrame(
            track,
            width=marker_size,
            height=marker_size,
            corner_radius=marker_size // 2,
            fg_color=accent,
            border_width=2,
            border_color="white",
        )
        dot.place(relx=marker_x, rely=0.5, anchor="center")

        ctk.CTkLabel(
            card,
            text=f"${lower:,.2f}  —  ${upper:,.2f}",
            text_color=MUTED,
            font=ctk.CTkFont(size=11),
        ).pack(anchor="w", padx=12)

        meta = (
            f"Edge {edge_pct:.1f}%  |  Fees ${fees_usd:,.2f}"
            if not in_range
            else f"Fees ${fees_usd:,.2f}  |  APR {float(row.get('apr_24h', 0) or 0):.1f}%"
        )
        ctk.CTkLabel(
            card,
            text=meta,
            text_color=WARNING if not in_range else MUTED,
            font=ctk.CTkFont(size=11),
        ).pack(anchor="w", padx=12, pady=(2, 8))
        return card

    def _orca_positions_as_rows(self, snapshot: OrcaBandSnapshot) -> list[dict[str, Any]]:
        rows: list[dict[str, Any]] = []
        for pos in snapshot.positions:
            rows.append(
                {
                    "address": pos.address,
                    "pair": pos.pool_label or snapshot.pool_label,
                    "pool_address": pos.pool_address or snapshot.pool_address,
                    "value_usd": float(pos.liquidity_usd or 0),
                    "fees_usd": float(pos.fees_usd or 0),
                    "in_range": bool(pos.in_range),
                    "lower_price": float(pos.lower_price or 0),
                    "upper_price": float(pos.upper_price or 0),
                    "current_price": float(pos.current_price or snapshot.current_price or 0),
                    "apr_24h": float(pos.apr_24h or snapshot.pool_apr_24h or 0),
                    "apr_7d": float(pos.apr_7d or snapshot.pool_apr_7d or 0),
                    "edge_pct": float(pos.edge_pct or 0),
                }
            )
        rows.sort(key=lambda row: (row["in_range"], -row["edge_pct"] if not row["in_range"] else row["edge_pct"]))
        return rows

    def _render_hot_positions_panel(self, positions: list[dict[str, Any]]) -> None:
        if not hasattr(self, "hot_positions_cards"):
            return

        for child in self.hot_positions_cards.winfo_children():
            child.destroy()

        pubkey = self.hot_wallet.get_pubkey().strip()
        if pubkey:
            lock = "unlocked" if self.hot_wallet.is_unlocked() else "locked"
            short = f"{pubkey[:6]}…{pubkey[-4:]}"
            self.hot_positions_wallet_label.configure(
                text=f"Hot wallet {short}  ({lock})",
                text_color=SUCCESS if self.hot_wallet.is_unlocked() else WARNING,
            )
        else:
            self.hot_positions_wallet_label.configure(
                text="Set up hot wallet on Orca LP tab",
                text_color=MUTED,
            )

        total_value = sum(float(row.get("value_usd", 0) or 0) for row in positions)
        in_count = sum(1 for row in positions if row.get("in_range"))
        out_count = len(positions) - in_count

        self.hot_positions_total_label.configure(text=f"${total_value:,.2f}")
        self.hot_positions_in_label.configure(text=f"{in_count} in range")
        if out_count:
            self.hot_positions_out_label.configure(
                text=f"{out_count} OUT OF BOUNDS",
                text_color=DANGER,
            )
            self.hot_positions_oob_badge.configure(text=f" {out_count} need attention ")
            self.hot_positions_oob_badge.pack(side="left", padx=(10, 0), before=self.hot_positions_wallet_label)
        else:
            self.hot_positions_out_label.configure(
                text="0 out of bounds" if positions else "no positions",
                text_color=MUTED,
            )
            self.hot_positions_oob_badge.pack_forget()

        if not positions:
            empty = ctk.CTkFrame(self.hot_positions_cards, fg_color=SECTION_BG, corner_radius=10)
            empty.pack(fill="x", padx=4, pady=4)
            ctk.CTkLabel(
                empty,
                text="No hot wallet bands yet — Orca LP tab: fund wallet, Refresh, then Create band",
                text_color=MUTED,
                font=ctk.CTkFont(size=14),
            ).pack(padx=20, pady=18)
            return

        for row in positions:
            self._make_visual_position_card(self.hot_positions_cards, row)

    def _build_tabs(self) -> None:
        self.tabs = ctk.CTkTabview(self, width=1220, height=700)
        self.tabs.pack(fill="both", expand=True, padx=20, pady=(0, 8))

        self.overview_tab = self.tabs.add("Overview")
        self.orca_tab = self.tabs.add("Orca LP")
        self.positions_tab = self.tabs.add("Bands")
        self.metrics_tab = self.tabs.add("Metrics & Fees")
        self.strategy_tab = self.tabs.add("SKR Strategy")
        self.advisor_tab = self.tabs.add("AI Advisor")
        self.settings_tab = self.tabs.add("Settings")

        self._build_overview_tab()
        self._build_orca_tab()
        self._build_positions_tab()
        self._build_metrics_tab()
        self._build_strategy_tab()
        self._build_advisor_tab()
        self._build_settings_tab()

    def _build_overview_tab(self) -> None:
        self.overview_cards = ctk.CTkFrame(self.overview_tab, fg_color="transparent")
        self.overview_cards.pack(fill="x", pady=(8, 16))

        self.card_labels: dict[str, ctk.CTkLabel] = {}
        card_defs = [
            ("total_value", "Orca Band Value", "$0.00"),
            ("avg_apr_24h", "Pool Fee APR (24h)", "0.00%"),
            ("avg_apr", "Pool Fee APR (7d avg)", "0.00%"),
            ("total_fees", "Unclaimed + Harvested Fees", "$0.00"),
            ("in_range", "In Range Now", "0.00%"),
            ("positions_count", "Orca Bands", "0"),
        ]
        for idx, (key, title, default) in enumerate(card_defs):
            card = self._make_card(self.overview_cards, title, default)
            card.grid(row=idx // 3, column=idx % 3, padx=8, pady=8, sticky="nsew")
            self.overview_cards.grid_columnconfigure(idx % 3, weight=1)
            self.card_labels[key] = card.value_label

        self.overview_errors = ctk.CTkTextbox(self.overview_tab, height=120)
        self.overview_errors.pack(fill="x", padx=8, pady=8)
        self.overview_errors.configure(state="disabled")

        self.overview_positions_frame = ctk.CTkScrollableFrame(
            self.overview_tab,
            label_text="Your Orca Bands",
            height=320,
        )
        self.overview_positions_frame.pack(fill="both", expand=True, padx=8, pady=8)

    def _make_card(self, parent: ctk.CTkFrame, title: str, value: str) -> Any:
        frame = ctk.CTkFrame(parent, fg_color=CARD_BG, corner_radius=12)
        title_label = ctk.CTkLabel(frame, text=title, text_color=MUTED)
        title_label.pack(anchor="w", padx=16, pady=(14, 4))
        value_label = ctk.CTkLabel(
            frame,
            text=value,
            font=ctk.CTkFont(size=22, weight="bold"),
        )
        value_label.pack(anchor="w", padx=16, pady=(0, 14))
        frame.value_label = value_label
        return frame

    def _build_positions_tab(self) -> None:
        style = ttk.Style()
        style.theme_use("clam")
        style.configure(
            "Treeview",
            background="#111827",
            fieldbackground="#111827",
            foreground="#e5e7eb",
            rowheight=28,
            borderwidth=0,
        )
        style.configure(
            "Treeview.Heading",
            background="#1f2937",
            foreground="#f9fafb",
            relief="flat",
        )
        style.map("Treeview", background=[("selected", "#2563eb")])

        columns = (
            "pair",
            "lower",
            "upper",
            "in_range",
            "edge",
            "value",
            "fees",
            "apr_24h",
            "apr_7d",
        )
        self.positions_tree = ttk.Treeview(
            self.positions_tab,
            columns=columns,
            show="headings",
            height=18,
        )
        headings = {
            "pair": "Pair",
            "lower": "Lower",
            "upper": "Upper",
            "in_range": "In Range",
            "edge": "Edge %",
            "value": "Value",
            "fees": "Fees",
            "apr_24h": "APR 24h",
            "apr_7d": "APR 7d",
        }
        widths = {
            "pair": 100,
            "lower": 90,
            "upper": 90,
            "in_range": 90,
            "edge": 70,
            "value": 90,
            "fees": 80,
            "apr_24h": 80,
            "apr_7d": 80,
        }
        for col in columns:
            self.positions_tree.heading(col, text=headings[col])
            self.positions_tree.column(col, width=widths[col], anchor="center")

        scrollbar = ttk.Scrollbar(
            self.positions_tab,
            orient="vertical",
            command=self.positions_tree.yview,
        )
        self.positions_tree.configure(yscrollcommand=scrollbar.set)
        self.positions_tree.pack(side="left", fill="both", expand=True, padx=(8, 0), pady=8)
        scrollbar.pack(side="right", fill="y", padx=(0, 8), pady=8)

        self.positions_tree.bind("<<TreeviewSelect>>", self._on_position_selected)

        detail_frame = ctk.CTkFrame(self.positions_tab, fg_color=CARD_BG)
        detail_frame.pack(fill="x", padx=8, pady=(0, 8))
        self.position_detail_label = ctk.CTkLabel(
            detail_frame,
            text="Select an Orca band for details.",
            justify="left",
            anchor="w",
        )
        self.position_detail_label.pack(fill="x", padx=12, pady=12)

        actions = ctk.CTkFrame(self.positions_tab, fg_color=SECTION_BG, corner_radius=10)
        actions.pack(fill="x", padx=8, pady=(0, 8))
        actions_inner = ctk.CTkFrame(actions, fg_color="transparent")
        actions_inner.pack(fill="x", padx=12, pady=10)
        ctk.CTkLabel(
            actions_inner,
            text="Selected band actions",
            font=ctk.CTkFont(weight="bold"),
        ).pack(side="left", padx=(0, 12))
        self.bands_close_button = ctk.CTkButton(
            actions_inner,
            text="Close selected",
            width=120,
            fg_color="#7f1d1d",
            command=lambda: self._close_selected_band_from_table(reopen=False),
        )
        self.bands_close_button.pack(side="left", padx=(0, 6))
        self.bands_reopen_button = ctk.CTkButton(
            actions_inner,
            text="Close & reopen",
            width=130,
            fg_color="#b45309",
            command=lambda: self._close_selected_band_from_table(reopen=True),
        )
        self.bands_reopen_button.pack(side="left")
        ctk.CTkLabel(
            actions,
            text="Unlock the hot wallet on the Orca LP tab. Out-of-bounds bands are good candidates to close.",
            text_color=MUTED,
            anchor="w",
            justify="left",
        ).pack(fill="x", padx=12, pady=(0, 10))

    def _build_metrics_tab(self) -> None:
        top = ctk.CTkFrame(self.metrics_tab, fg_color="transparent")
        top.pack(fill="x", padx=8, pady=8)

        self.metrics_position_menu = ctk.CTkOptionMenu(
            top,
            values=["No positions"],
            command=self._update_metrics_chart,
            width=280,
        )
        self.metrics_position_menu.pack(side="left", padx=(0, 12))

        self.fees_summary_label = ctk.CTkLabel(
            top,
            text="Fees vs estimated costs will appear after refresh.",
            justify="left",
        )
        self.fees_summary_label.pack(side="left", fill="x", expand=True)

        chart_frame = ctk.CTkFrame(self.metrics_tab, fg_color=CARD_BG)
        chart_frame.pack(fill="both", expand=True, padx=8, pady=8)

        self.figure = Figure(figsize=(8, 4), dpi=100, facecolor=CARD_BG)
        self.ax = self.figure.add_subplot(111)
        self._style_chart_axes()
        self.chart_canvas = FigureCanvasTkAgg(self.figure, master=chart_frame)
        self.chart_canvas.get_tk_widget().pack(fill="both", expand=True, padx=8, pady=8)

        swap_frame = ctk.CTkFrame(self.metrics_tab, fg_color=CARD_BG)
        swap_frame.pack(fill="both", expand=True, padx=8, pady=(0, 8))

        ctk.CTkLabel(
            swap_frame,
            text="Live Swap Comparison (read-only)",
            font=ctk.CTkFont(weight="bold"),
        ).pack(anchor="w", padx=12, pady=(12, 4))
        ctk.CTkLabel(
            swap_frame,
            text=(
                "Compares Kamino KSwap routers (Raydium, Jupiter Metis, DFlow, Titan, …), "
                "Jupiter API, and Raydium direct. Best output highlighted."
            ),
            text_color=MUTED,
            justify="left",
            anchor="w",
            wraplength=900,
        ).pack(fill="x", padx=12, pady=(0, 8))

        swap_row = ctk.CTkFrame(swap_frame, fg_color="transparent")
        swap_row.pack(fill="x", padx=12, pady=4)

        self.swap_amount_entry = ctk.CTkEntry(swap_row, placeholder_text="Amount", width=120)
        self.swap_amount_entry.insert(0, "1.0")
        self.swap_amount_entry.pack(side="left", padx=(0, 8))

        self.swap_direction = ctk.CTkOptionMenu(
            swap_row,
            values=["SOL → USDC", "USDC → SOL"],
            width=140,
        )
        self.swap_direction.pack(side="left", padx=(0, 8))

        ctk.CTkButton(
            swap_row,
            text="Compare Live Quotes",
            command=self._fetch_swap_comparison,
        ).pack(side="left")

        self.swap_recommendation_label = ctk.CTkLabel(
            swap_frame,
            text="Run a comparison to see best venue by output amount.",
            justify="left",
            anchor="w",
        )
        self.swap_recommendation_label.pack(fill="x", padx=12, pady=(8, 4))

        swap_table_wrap = ctk.CTkFrame(swap_frame, fg_color="transparent")
        swap_table_wrap.pack(fill="both", expand=True, padx=12, pady=(0, 12))

        swap_columns = (
            "rank",
            "provider",
            "venue",
            "output",
            "min_output",
            "impact",
            "fees",
            "route",
        )
        self.swap_tree = ttk.Treeview(
            swap_table_wrap,
            columns=swap_columns,
            show="headings",
            height=7,
        )
        swap_headings = {
            "rank": "#",
            "provider": "Provider",
            "venue": "Venue",
            "output": "Output",
            "min_output": "Min Out",
            "impact": "Impact %",
            "fees": "Fees (bps)",
            "route": "Route / Notes",
        }
        swap_widths = {
            "rank": 36,
            "provider": 110,
            "venue": 120,
            "output": 100,
            "min_output": 100,
            "impact": 72,
            "fees": 72,
            "route": 280,
        }
        for col in swap_columns:
            self.swap_tree.heading(col, text=swap_headings[col])
            anchor = "w" if col in {"provider", "venue", "route"} else "center"
            self.swap_tree.column(col, width=swap_widths[col], anchor=anchor)

        swap_scroll = ttk.Scrollbar(
            swap_table_wrap,
            orient="vertical",
            command=self.swap_tree.yview,
        )
        self.swap_tree.configure(yscrollcommand=swap_scroll.set)
        self.swap_tree.pack(side="left", fill="both", expand=True)
        swap_scroll.pack(side="right", fill="y")

    def _build_advisor_tab(self) -> None:
        top = ctk.CTkFrame(self.advisor_tab, fg_color=CARD_BG)
        top.pack(fill="x", padx=8, pady=8)

        ctk.CTkLabel(
            top,
            text="AI Portfolio Advisor",
            font=ctk.CTkFont(size=18, weight="bold"),
        ).pack(anchor="w", padx=12, pady=(12, 4))
        ctk.CTkLabel(
            top,
            text=(
                "Conservative guidance for SKR rotation, CLMM band placement, and swap timing. "
                "Uses live portfolio + quote data; optional LLM narrative if API key is set."
            ),
            text_color=MUTED,
            justify="left",
            anchor="w",
            wraplength=900,
        ).pack(fill="x", padx=12, pady=(0, 8))

        controls = ctk.CTkFrame(top, fg_color="transparent")
        controls.pack(fill="x", padx=12, pady=(0, 12))

        ctk.CTkLabel(controls, text="Risk profile:").pack(side="left", padx=(0, 8))
        self.risk_profile_menu = ctk.CTkOptionMenu(
            controls,
            values=["conservative", "balanced", "growth"],
            width=140,
        )
        self.risk_profile_menu.set(self.settings.get("risk_profile", "conservative"))
        self.risk_profile_menu.pack(side="left", padx=(0, 16))

        ctk.CTkButton(
            controls,
            text="Generate Guidance",
            command=self._generate_advisor_guidance,
            width=160,
        ).pack(side="left")

        self.advisor_status_label = ctk.CTkLabel(
            controls,
            text="",
            text_color=MUTED,
            anchor="w",
        )
        self.advisor_status_label.pack(side="left", padx=12)

        self.advisor_text = ctk.CTkTextbox(self.advisor_tab, wrap="word")
        self.advisor_text.pack(fill="both", expand=True, padx=8, pady=(0, 8))
        self.advisor_text.insert(
            "1.0",
            (
                "Click Generate Guidance for a personalized plan.\n\n"
                f"Default SKR position: {self.settings.get('skr_balance', 0):,.0f} SKR "
                "(Seeker — adjust in Settings).\n\n"
                "Informational only — not financial advice."
            ),
        )
        self.advisor_text.configure(state="disabled")

    def _build_strategy_tab(self) -> None:
        stake_header = ctk.CTkFrame(self.strategy_tab, fg_color=CARD_BG)
        stake_header.pack(fill="x", padx=8, pady=(8, 4))

        ctk.CTkLabel(
            stake_header,
            text="SKR Guardian Staking",
            font=ctk.CTkFont(size=18, weight="bold"),
        ).pack(anchor="w", padx=12, pady=(12, 4))
        ctk.CTkLabel(
            stake_header,
            text=(
                "Pulls your Solana Mobile Guardian stake (staked + liquid SKR, APY, rewards). "
                "Orca uses wallet SOL; SKR unstake is only for rotation sells when the signal fires."
            ),
            text_color=MUTED,
            justify="left",
            anchor="w",
            wraplength=920,
        ).pack(fill="x", padx=12, pady=(0, 8))

        stake_row = ctk.CTkFrame(stake_header, fg_color="transparent")
        stake_row.pack(fill="x", padx=12, pady=(0, 8))
        ctk.CTkButton(stake_row, text="Refresh Staking Stats", command=self._refresh_skr_staking).pack(
            side="left"
        )
        self.staking_status_label = ctk.CTkLabel(stake_row, text="Not loaded yet", anchor="w")
        self.staking_status_label.pack(side="left", padx=12)

        self.staking_summary_label = ctk.CTkLabel(
            stake_header,
            text="Staking: —",
            justify="left",
            anchor="w",
        )
        self.staking_summary_label.pack(fill="x", padx=12, pady=(0, 12))

        header = ctk.CTkFrame(self.strategy_tab, fg_color=CARD_BG)
        header.pack(fill="x", padx=8, pady=8)

        ctk.CTkLabel(
            header,
            text="SKR Smart Rotation",
            font=ctk.CTkFont(size=18, weight="bold"),
        ).pack(anchor="w", padx=12, pady=(12, 4))
        ctk.CTkLabel(
            header,
            text=(
                "Watches SKR price (DexScreener, Jupiter, Kamino), signals small tranche sells on "
                "bounces/take-profit, compares swap routes, and recommends Kamino vault deployment. "
                "Pilot mode defaults to ~$500/tranche. Execution is manual until wallet signing is added."
            ),
            text_color=MUTED,
            justify="left",
            anchor="w",
            wraplength=920,
        ).pack(fill="x", padx=12, pady=(0, 8))

        row = ctk.CTkFrame(header, fg_color="transparent")
        row.pack(fill="x", padx=12, pady=(0, 12))
        ctk.CTkButton(row, text="Run Strategy Check", command=self._run_rotation_strategy).pack(side="left")
        ctk.CTkButton(
            row,
            text="Mark Tranche Done",
            command=self._mark_rotation_tranche,
            fg_color="#166534",
        ).pack(side="left", padx=8)
        self.strategy_signal_label = ctk.CTkLabel(row, text="Not checked yet", anchor="w")
        self.strategy_signal_label.pack(side="left", padx=12)

        ctrl = ctk.CTkFrame(header, fg_color="transparent")
        ctrl.pack(fill="x", padx=12, pady=(0, 8))
        self.skr_auto_deploy_switch = ctk.CTkSwitch(
            ctrl,
            text="Auto-sell SKR tranche → deploy into Orca band",
            command=self._toggle_skr_auto_deploy,
        )
        self.skr_auto_deploy_switch.pack(side="left", padx=(0, 18))
        if int(self.settings.get("skr_auto_deploy_to_band", 0)):
            self.skr_auto_deploy_switch.select()
        self.orca_live_switch = ctk.CTkSwitch(
            ctrl,
            text="Live execution (off = dry-run)",
            command=self._toggle_orca_live,
        )
        self.orca_live_switch.pack(side="left")
        if int(self.settings.get("orca_auto_live", 0)):
            self.orca_live_switch.select()

        basis_row = ctk.CTkFrame(header, fg_color="transparent")
        basis_row.pack(fill="x", padx=12, pady=(0, 8))
        ctk.CTkLabel(basis_row, text="My SKR avg cost ($):").pack(side="left", padx=(0, 6))
        self.skr_cost_basis_entry = ctk.CTkEntry(basis_row, width=120)
        self.skr_cost_basis_entry.insert(0, str(self.settings.get("skr_cost_basis_usd", 0) or 0))
        self.skr_cost_basis_entry.pack(side="left", padx=(0, 6))
        ctk.CTkLabel(basis_row, text="Min profit to sell (%):").pack(side="left", padx=(12, 6))
        self.skr_min_profit_entry = ctk.CTkEntry(basis_row, width=80)
        self.skr_min_profit_entry.insert(0, str(self.settings.get("skr_min_profit_pct", 20) or 0))
        self.skr_min_profit_entry.pack(side="left", padx=(0, 6))
        ctk.CTkButton(
            basis_row, text="Save", width=70, command=self._save_skr_cost_basis
        ).pack(side="left", padx=(6, 0))

        self.strategy_price_label = ctk.CTkLabel(
            header,
            text="Prices: —",
            justify="left",
            anchor="w",
        )
        self.strategy_price_label.pack(fill="x", padx=12, pady=(0, 8))

        chart_frame = ctk.CTkFrame(self.strategy_tab, fg_color=CARD_BG)
        chart_frame.pack(fill="x", padx=8, pady=(0, 8))
        ctk.CTkLabel(
            chart_frame,
            text="SKR Price & Sell Points",
            font=ctk.CTkFont(size=15, weight="bold"),
        ).pack(anchor="w", padx=12, pady=(10, 2))
        self.skr_figure = Figure(figsize=(8, 2.6), dpi=100)
        self.skr_figure.patch.set_facecolor("#111827")
        self.skr_ax = self.skr_figure.add_subplot(111)
        self.skr_canvas = FigureCanvasTkAgg(self.skr_figure, master=chart_frame)
        self.skr_canvas.get_tk_widget().pack(fill="x", padx=12, pady=(0, 10))
        self._render_skr_chart()

        self.strategy_detail = ctk.CTkTextbox(self.strategy_tab, wrap="word", height=220)
        self.strategy_detail.pack(fill="both", expand=True, padx=8, pady=(0, 8))
        self.strategy_detail.insert(
            "1.0",
            "Click Run Strategy Check to watch SKR price and get tranche + vault guidance.\n",
        )
        self.strategy_detail.configure(state="disabled")

    def _orca_section(
        self,
        parent: ctk.CTkFrame,
        step: str,
        title: str,
        subtitle: str = "",
    ) -> ctk.CTkFrame:
        card = ctk.CTkFrame(
            parent,
            fg_color=SECTION_BG,
            corner_radius=10,
            border_width=1,
            border_color=SECTION_BORDER,
        )
        card.pack(fill="x", padx=2, pady=6)

        header = ctk.CTkFrame(card, fg_color="transparent")
        header.pack(fill="x", padx=14, pady=(12, 4))
        ctk.CTkLabel(
            header,
            text=step,
            width=30,
            height=22,
            corner_radius=6,
            fg_color=ACCENT,
            text_color="white",
            font=ctk.CTkFont(size=11, weight="bold"),
        ).pack(side="left", padx=(0, 10))
        ctk.CTkLabel(header, text=title, font=ctk.CTkFont(size=14, weight="bold")).pack(side="left")
        if subtitle:
            ctk.CTkLabel(
                card,
                text=subtitle,
                text_color=MUTED,
                justify="left",
                anchor="w",
                wraplength=520,
            ).pack(fill="x", padx=14, pady=(0, 8))

        body = ctk.CTkFrame(card, fg_color="transparent")
        body.pack(fill="x", padx=14, pady=(0, 12))
        return body

    def _build_orca_tab(self) -> None:
        top = ctk.CTkFrame(self.orca_tab, fg_color=CARD_BG, corner_radius=12)
        top.pack(fill="x", padx=8, pady=(8, 4))
        top_head = ctk.CTkFrame(top, fg_color="transparent")
        top_head.pack(fill="x", padx=14, pady=(12, 6))
        ctk.CTkLabel(
            top_head,
            text="Orca LP Workflow",
            font=ctk.CTkFont(size=18, weight="bold"),
        ).pack(side="left")
        self.orca_status_label = ctk.CTkLabel(
            top_head,
            text="Not loaded yet",
            text_color=MUTED,
            anchor="e",
        )
        self.orca_status_label.pack(side="right", fill="x", expand=True, padx=(12, 0))
        ctk.CTkLabel(
            top,
            text=(
                "Set up hot wallet → fund round-trip → refresh positions → create or close bands. "
                "SKR stays on your main wallet; Orca bands use the hot wallet only."
            ),
            text_color=MUTED,
            justify="left",
            anchor="w",
            wraplength=1100,
        ).pack(fill="x", padx=14, pady=(0, 12))

        scroll = ctk.CTkScrollableFrame(self.orca_tab, label_text="", fg_color="transparent")
        scroll.pack(fill="both", expand=True, padx=8, pady=4)

        columns = ctk.CTkFrame(scroll, fg_color="transparent")
        columns.pack(fill="x")
        columns.grid_columnconfigure(0, weight=1, uniform="orca_col")
        columns.grid_columnconfigure(1, weight=1, uniform="orca_col")

        left_col = ctk.CTkFrame(columns, fg_color="transparent")
        left_col.grid(row=0, column=0, sticky="nsew", padx=(0, 6))
        right_col = ctk.CTkFrame(columns, fg_color="transparent")
        right_col.grid(row=0, column=1, sticky="nsew", padx=(6, 0))

        wallet_body = self._orca_section(
            left_col,
            "1",
            "Hot wallet",
            "Local signing key for Orca bands and overnight auto-rebalance.",
        )
        hot_btn_row = ctk.CTkFrame(wallet_body, fg_color="transparent")
        hot_btn_row.pack(fill="x", pady=(0, 8))
        for text, width, cmd, color in (
            ("Generate", 88, self._hot_wallet_generate, ACCENT),
            ("Import", 80, self._hot_wallet_import, "#374151"),
            ("Unlock", 76, self._hot_wallet_unlock, "#166534"),
            ("Lock", 64, self._hot_wallet_lock, "#374151"),
            ("Remove", 80, self._hot_wallet_remove, "#7f1d1d"),
        ):
            ctk.CTkButton(hot_btn_row, text=text, width=width, command=cmd, fg_color=color).pack(
                side="left", padx=(0, 6)
            )
        self.orca_hot_wallet_label = ctk.CTkLabel(
            wallet_body,
            text="Hot wallet: not set up",
            justify="left",
            anchor="w",
            text_color=MUTED,
        )
        self.orca_hot_wallet_label.pack(fill="x")

        fund_body = self._orca_section(
            left_col,
            "2",
            "Fund hot wallet",
            "Test a small round-trip before depositing your full band amount.",
        )
        transfer_controls = ctk.CTkFrame(fund_body, fg_color="transparent")
        transfer_controls.pack(fill="x", pady=(0, 6))
        ctk.CTkLabel(transfer_controls, text="Asset").grid(row=0, column=0, sticky="w", padx=(0, 8))
        self.hot_transfer_asset = ctk.CTkComboBox(
            transfer_controls,
            values=["SOL", "USDC"],
            width=90,
            state="readonly",
        )
        self.hot_transfer_asset.set("SOL")
        self.hot_transfer_asset.grid(row=0, column=1, sticky="w", padx=(0, 16))
        ctk.CTkLabel(transfer_controls, text="Amount").grid(row=0, column=2, sticky="w", padx=(0, 8))
        self.hot_transfer_amount_entry = ctk.CTkEntry(
            transfer_controls,
            width=110,
            placeholder_text="e.g. 0.1",
        )
        self.hot_transfer_amount_entry.grid(row=0, column=3, sticky="w", padx=(0, 8))
        ctk.CTkButton(
            transfer_controls,
            text="Max",
            width=48,
            command=self._fill_hot_transfer_max,
            fg_color="#374151",
        ).grid(row=0, column=4, sticky="w")

        transfer_btns = ctk.CTkFrame(fund_body, fg_color="transparent")
        transfer_btns.pack(fill="x")
        ctk.CTkButton(
            transfer_btns,
            text="Fund from main wallet",
            command=self._fund_hot_wallet,
            fg_color=ACCENT,
        ).pack(side="left", padx=(0, 6))
        ctk.CTkButton(
            transfer_btns,
            text="Withdraw to main",
            command=self._withdraw_hot_wallet,
            fg_color="#166534",
        ).pack(side="left", padx=(0, 6))
        ctk.CTkButton(
            transfer_btns,
            text="Withdraw max",
            command=self._withdraw_hot_wallet_max,
            fg_color="#14532d",
        ).pack(side="left")

        pool_body = self._orca_section(
            right_col,
            "3",
            "Pool & positions",
            "Refresh loads all Orca bands on the hot wallet. Out-of-bounds bands appear first.",
        )
        pool_actions = ctk.CTkFrame(pool_body, fg_color="transparent")
        pool_actions.pack(fill="x", pady=(0, 8))
        ctk.CTkButton(pool_actions, text="Refresh", width=90, command=self._refresh_orca_band).pack(
            side="left", padx=(0, 8)
        )
        self.orca_summary_label = ctk.CTkLabel(
            pool_actions,
            text="Pool: — | Wallet: —",
            justify="left",
            anchor="w",
            text_color=MUTED,
        )
        self.orca_summary_label.pack(side="left", fill="x", expand=True)

        ctk.CTkLabel(pool_body, text="Select band", text_color=MUTED).pack(anchor="w", pady=(0, 4))
        self.orca_position_menu = ctk.CTkOptionMenu(
            pool_body,
            values=["Refresh Orca data first"],
            width=480,
        )
        self.orca_position_menu.set("Refresh Orca data first")
        self.orca_position_menu.pack(fill="x", pady=(0, 8))

        manage_btns = ctk.CTkFrame(pool_body, fg_color="transparent")
        manage_btns.pack(fill="x")
        self.orca_close_button = ctk.CTkButton(
            manage_btns,
            text="Close selected",
            fg_color="#7f1d1d",
            command=lambda: self._close_selected_orca_position(reopen=False),
        )
        self.orca_close_button.pack(side="left", padx=(0, 6))
        self.orca_rebalance_selected_button = ctk.CTkButton(
            manage_btns,
            text="Close & reopen",
            fg_color="#b45309",
            command=lambda: self._close_selected_orca_position(reopen=True),
        )
        self.orca_rebalance_selected_button.pack(side="left")

        create_body = self._orca_section(
            right_col,
            "4",
            "Create new band",
            "Opens a centered SOL/USDC band on your configured pool using hot-wallet funds.",
        )
        create_row = ctk.CTkFrame(create_body, fg_color="transparent")
        create_row.pack(fill="x")
        ctk.CTkLabel(create_row, text="SOL to deposit (0 = auto)").pack(side="left", padx=(0, 8))
        self.orca_sol_deposit_entry = ctk.CTkEntry(create_row, width=100)
        self.orca_sol_deposit_entry.insert(0, str(self.settings.get("orca_sol_deposit", 0) or 0))
        self.orca_sol_deposit_entry.pack(side="left", padx=(0, 12))
        self.orca_create_button = ctk.CTkButton(
            create_row,
            text="Create band",
            command=self._create_orca_band,
            fg_color="#166534",
        )
        self.orca_create_button.pack(side="left")

        auto_body = self._orca_section(
            scroll,
            "5",
            "Auto-rebalance (overnight)",
            "Runs while this app is open. Hot wallet must stay unlocked.",
        )
        self.orca_auto_switch = ctk.CTkSwitch(
            auto_body,
            text="Enable auto-rebalance",
            command=self._toggle_orca_auto_rebalance,
        )
        self.orca_auto_switch.pack(anchor="w", pady=(0, 10))
        if int(self.settings.get("orca_auto_rebalance_enabled", 0)):
            self.orca_auto_switch.select()

        auto_grid = ctk.CTkFrame(auto_body, fg_color="transparent")
        auto_grid.pack(fill="x")
        auto_grid.grid_columnconfigure(1, weight=1)
        auto_grid.grid_columnconfigure(3, weight=1)

        ctk.CTkLabel(auto_grid, text="Timing", font=ctk.CTkFont(weight="bold")).grid(
            row=0, column=0, columnspan=4, sticky="w", pady=(0, 6)
        )
        ctk.CTkLabel(auto_grid, text="Check every (sec)").grid(row=1, column=0, sticky="w", padx=(0, 8))
        self.orca_auto_interval_entry = ctk.CTkEntry(auto_grid, width=72)
        self.orca_auto_interval_entry.insert(
            0, str(int(self.settings.get("orca_auto_rebalance_seconds", 300) or 300))
        )
        self.orca_auto_interval_entry.grid(row=1, column=1, sticky="w", padx=(0, 16))
        ctk.CTkLabel(auto_grid, text="Min hours between").grid(row=1, column=2, sticky="w", padx=(0, 8))
        self.orca_auto_cooldown_entry = ctk.CTkEntry(auto_grid, width=72)
        self.orca_auto_cooldown_entry.insert(
            0, str(float(self.settings.get("orca_auto_min_hours_between", 1) or 1))
        )
        self.orca_auto_cooldown_entry.grid(row=1, column=3, sticky="w")

        timing_btns = ctk.CTkFrame(auto_body, fg_color="transparent")
        timing_btns.pack(fill="x", pady=(6, 10))
        self.orca_bypass_cooldown_switch = ctk.CTkSwitch(
            timing_btns,
            text="Override cooldown",
            command=self._toggle_orca_bypass_cooldown,
        )
        self.orca_bypass_cooldown_switch.pack(side="left", padx=(0, 12))
        if int(self.settings.get("orca_auto_bypass_cooldown", 0)):
            self.orca_bypass_cooldown_switch.select()
        ctk.CTkButton(
            timing_btns,
            text="Apply timing",
            width=100,
            command=self._save_orca_rebalance_timing,
            fg_color="#374151",
        ).pack(side="left")

        ctk.CTkLabel(auto_body, text="Triggers", font=ctk.CTkFont(weight="bold")).pack(anchor="w", pady=(0, 6))
        trigger_row = ctk.CTkFrame(auto_body, fg_color="transparent")
        trigger_row.pack(fill="x", pady=(0, 6))
        self.orca_oob_only_switch = ctk.CTkSwitch(
            trigger_row,
            text="Only rebalance out-of-bounds bands",
            command=self._toggle_orca_oob_only,
        )
        self.orca_oob_only_switch.pack(anchor="w", pady=(0, 6))
        if int(self.settings.get("orca_auto_rebalance_oob_only", 1)):
            self.orca_oob_only_switch.select()

        band_controls = ctk.CTkFrame(auto_body, fg_color="transparent")
        band_controls.pack(fill="x")
        self.orca_tight_bands_switch = ctk.CTkSwitch(
            band_controls,
            text="Tight bands (4% width)",
            command=self._toggle_orca_tight_bands,
        )
        self.orca_tight_bands_switch.pack(side="left", padx=(0, 12))
        if int(self.settings.get("orca_tight_bands", 0)):
            self.orca_tight_bands_switch.select()
        ctk.CTkLabel(band_controls, text="Edge trigger %").pack(side="left", padx=(0, 6))
        self.orca_edge_entry = ctk.CTkEntry(band_controls, width=56)
        default_edge = (
            float(self.settings.get("orca_tight_edge_pct", 2.0) or 2.0)
            if int(self.settings.get("orca_tight_bands", 0))
            else float(self.settings.get("rebalance_edge_pct", 5.0) or 5.0)
        )
        self.orca_edge_entry.insert(0, str(default_edge))
        self.orca_edge_entry.pack(side="left", padx=(0, 8))
        ctk.CTkButton(
            band_controls,
            text="Apply triggers",
            width=110,
            command=self._save_orca_band_trigger,
            fg_color="#374151",
        ).pack(side="left")
        ctk.CTkLabel(
            auto_body,
            text="OOB-only mode ignores edge % for in-range bands. Tight bands need enough SOL/USDC (min 3% width).",
            text_color=MUTED,
            justify="left",
            anchor="w",
            wraplength=1000,
        ).pack(fill="x", pady=(8, 0))

        costs = ctk.CTkFrame(self.orca_tab, fg_color=CARD_BG, corner_radius=12)
        costs.pack(fill="x", padx=8, pady=(4, 4))
        cost_head = ctk.CTkFrame(costs, fg_color="transparent")
        cost_head.pack(fill="x", padx=14, pady=(10, 2))
        ctk.CTkLabel(cost_head, text="Rebalance history", font=ctk.CTkFont(size=14, weight="bold")).pack(
            side="left"
        )
        ctk.CTkButton(cost_head, text="Refresh", width=72, command=self._refresh_cost_panel).pack(side="right")
        self.orca_cost_summary = ctk.CTkLabel(
            costs,
            text="No rebalances recorded yet.",
            justify="left",
            anchor="w",
            text_color=MUTED,
        )
        self.orca_cost_summary.pack(fill="x", padx=14, pady=(0, 4))
        self.orca_cost_box = ctk.CTkTextbox(
            costs, wrap="none", height=110, font=ctk.CTkFont(family="Courier New", size=12)
        )
        self.orca_cost_box.pack(fill="x", padx=14, pady=(0, 10))
        self.orca_cost_box.configure(state="disabled")

        detail_wrap = ctk.CTkFrame(self.orca_tab, fg_color=CARD_BG, corner_radius=12)
        detail_wrap.pack(fill="both", expand=True, padx=8, pady=(0, 8))
        ctk.CTkLabel(
            detail_wrap,
            text="Deposit plan & position details",
            font=ctk.CTkFont(size=14, weight="bold"),
        ).pack(anchor="w", padx=14, pady=(10, 4))
        self.orca_detail = ctk.CTkTextbox(detail_wrap, wrap="word", height=200)
        self.orca_detail.pack(fill="both", expand=True, padx=14, pady=(0, 12))
        self.orca_detail.insert(
            "1.0",
            "Workflow:\n"
            "1) Set up and unlock hot wallet\n"
            "2) Fund a small test amount from your main wallet, then withdraw to confirm\n"
            "3) Refresh to load positions — pick an out-of-bounds band to close if needed\n"
            "4) Create a new band or enable auto-rebalance for overnight\n",
        )
        self.orca_detail.configure(state="disabled")
        self._sync_hot_wallet_ui()
        self._refresh_cost_panel()

    def _build_settings_tab(self) -> None:
        form = ctk.CTkScrollableFrame(self.settings_tab, label_text="Dashboard Settings")
        form.pack(fill="both", expand=True, padx=8, pady=8)

        self.setting_entries: dict[str, ctk.CTkEntry] = {}
        fields = [
            ("wallet", "Default Wallet", "text"),
            ("reown_project_id", "Reown / WalletConnect Project ID", "text"),
            ("band_width_pct", "Preferred Band Width %", "number"),
            ("rebalance_edge_pct", "Rebalance Edge Threshold %", "number"),
            ("jupiter_slippage_bps", "Jupiter Slippage (bps)", "number"),
            ("auto_refresh_seconds", "Auto-Refresh Interval (sec)", "number"),
            ("estimate_rebalance_cost_usd", "Est. Rebalance Cost (USD)", "number"),
            ("estimate_swap_cost_usd", "Est. Swap Cost (USD)", "number"),
            ("rpc_url", "Solana RPC URL", "text"),
            ("kamino_api_key", "Kamino API Key (optional)", "text"),
            ("jupiter_api_key", "Jupiter API Key (optional)", "text"),
            ("birdeye_api_key", "Birdeye API Key (optional)", "text"),
            ("proxy_url", "Proxy URL (optional — Nord SOCKS5)", "text"),
            ("swap_router_types", "Swap Routers (Kamino KSwap, comma-separated)", "text"),
            ("swap_compare_mode", "Swap Rank Mode (best_output or lowest_fees)", "text"),
            ("skr_mint", "SKR Token Mint (Seeker)", "text"),
            ("skr_balance", "SKR Balance (manual fallback)", "number"),
            ("skr_staked", "SKR Staked (manual fallback)", "number"),
            ("skr_staking_apy_pct", "SKR Staking APY % (manual fallback)", "number"),
            ("ai_provider", "AI Provider (off, openai, xai, openrouter)", "text"),
            ("ai_api_key", "AI API Key (optional)", "text"),
            ("ai_base_url", "AI Base URL (optional override)", "text"),
            ("ai_model", "AI Model (optional override)", "text"),
            ("rotation_pilot_usd", "Rotation Pilot $ per Tranche", "number"),
            ("rotation_tranche_pct", "Rotation Max % of Remaining SKR", "number"),
            ("rotation_min_hours_between", "Min Hours Between Tranches", "number"),
            ("rotation_min_recovery_pct", "Min % Bounce From Low to Sell", "number"),
            ("rotation_pause_below_usd", "Pause Sells Below SKR Price ($)", "number"),
            ("rotation_take_profit_usd", "Take Profit SKR Price ($, 0=off)", "number"),
            ("rotation_monitor_seconds", "SKR Price Monitor Interval (sec)", "number"),
            ("target_kamino_strategy", "Target Kamino Vault (strategy address)", "text"),
            ("orca_sol_usdc_pool", "Orca SOL/USDC Pool Address", "text"),
            ("orca_sol_deposit", "Default SOL Deposit (0 = auto)", "number"),
            ("orca_auto_rebalance_seconds", "Orca Auto-Rebalance Interval (sec)", "number"),
            ("orca_auto_min_hours_between", "Min Hours Between Auto Actions", "number"),
            ("orca_auto_live", "Auto-Rebalance Live (1=sign/broadcast, 0=dry-run)", "number"),
            ("max_auto_trade_usd", "Max Auto Trade $ (per-action cap)", "number"),
            ("broadcast_skip_preflight", "Skip Preflight Sim (0=safer, 1=force)", "number"),
            ("orca_auto_route_best_dex", "Route Swaps via Best DEX (1=on)", "number"),
            ("ta_range_enabled", "AI/TA Band Sizing (1=on, 0=fixed width)", "number"),
            ("ta_lookback_days", "TA Lookback (days)", "number"),
            ("ta_vol_multiplier", "TA Volatility Multiplier", "number"),
            ("ta_band_min_pct", "TA Band Min Width %", "number"),
            ("ta_band_max_pct", "TA Band Max Width %", "number"),
            ("skr_auto_deploy_to_band", "Auto Sell SKR → Deploy to Band (1=on)", "number"),
        ]
        for key, label, _field_type in fields:
            ctk.CTkLabel(form, text=label, anchor="w").pack(fill="x", padx=8, pady=(10, 2))
            entry = ctk.CTkEntry(form)
            entry.insert(0, str(self.settings.get(key, "")))
            entry.pack(fill="x", padx=8, pady=(0, 4))
            self.setting_entries[key] = entry

        ctk.CTkLabel(form, text="Preferred Strategy Types", anchor="w").pack(
            fill="x", padx=8, pady=(10, 2)
        )
        self.strategy_types_var = tk.StringVar(
            value=",".join(self.settings.get("preferred_strategy_types", []))
        )
        ctk.CTkEntry(form, textvariable=self.strategy_types_var).pack(fill="x", padx=8, pady=(0, 4))

        ctk.CTkLabel(form, text="Theme", anchor="w").pack(fill="x", padx=8, pady=(10, 2))
        self.theme_menu = ctk.CTkOptionMenu(form, values=["dark", "light", "system"])
        self.theme_menu.set(self.settings.get("theme", "dark"))
        self.theme_menu.pack(fill="x", padx=8, pady=(0, 8))

        wallet_frame = ctk.CTkFrame(form, fg_color=CARD_BG, corner_radius=10)
        wallet_frame.pack(fill="x", padx=8, pady=(12, 8))
        ctk.CTkLabel(
            wallet_frame,
            text="Wallet Connect (live trades)",
            font=ctk.CTkFont(weight="bold"),
            anchor="w",
        ).pack(fill="x", padx=12, pady=(12, 4))
        ctk.CTkLabel(
            wallet_frame,
            text=(
                "Jupiter Wallet and Phantom connect without any Project ID — click Connect in the header. "
                "Optional: get a free Project ID at https://dashboard.reown.com only if you want "
                "WalletConnect QR (mobile wallets). Orca band creation uses the same bridge to sign."
            ),
            justify="left",
            anchor="w",
            wraplength=760,
            text_color=MUTED,
        ).pack(fill="x", padx=12, pady=(0, 12))

        vpn_frame = ctk.CTkFrame(form, fg_color=CARD_BG, corner_radius=10)
        vpn_frame.pack(fill="x", padx=8, pady=(8, 8))
        ctk.CTkLabel(
            vpn_frame,
            text="Kamino + Nord VPN",
            font=ctk.CTkFont(weight="bold"),
            anchor="w",
        ).pack(fill="x", padx=12, pady=(12, 4))
        ctk.CTkLabel(
            vpn_frame,
            text=(
                "Kamino API is geo-blocked in some regions. Connect Nord VPN before "
                "launching or refreshing the dashboard. The app uses your system VPN "
                "tunnel automatically — no extra config needed for normal Nord use."
            ),
            justify="left",
            anchor="w",
            wraplength=760,
        ).pack(fill="x", padx=12, pady=(0, 4))
        ctk.CTkLabel(
            vpn_frame,
            text=NORD_PROXY_HINT,
            text_color=MUTED,
            justify="left",
            anchor="w",
            wraplength=760,
        ).pack(fill="x", padx=12, pady=(0, 8))

        vpn_actions = ctk.CTkFrame(vpn_frame, fg_color="transparent")
        vpn_actions.pack(fill="x", padx=12, pady=(0, 8))
        ctk.CTkButton(
            vpn_actions,
            text="Test Kamino Connection",
            command=self._test_kamino_connection,
            width=180,
        ).pack(side="left")
        self.kamino_test_label = ctk.CTkLabel(
            vpn_actions,
            text="Not tested yet.",
            text_color=MUTED,
            anchor="w",
        )
        self.kamino_test_label.pack(side="left", padx=12)

        sources_frame = ctk.CTkFrame(form, fg_color=CARD_BG, corner_radius=10)
        sources_frame.pack(fill="x", padx=8, pady=(8, 8))
        ctk.CTkLabel(
            sources_frame,
            text="Active Data Sources",
            font=ctk.CTkFont(weight="bold"),
            anchor="w",
        ).pack(fill="x", padx=12, pady=(12, 4))
        ctk.CTkLabel(
            sources_frame,
            text=(
                "Uncheck sources you want to skip when off VPN or to reduce API calls. "
                "Kamino sources need Nord VPN in blocked regions."
            ),
            justify="left",
            anchor="w",
            wraplength=760,
            text_color=MUTED,
        ).pack(fill="x", padx=12, pady=(0, 8))

        enabled = merge_enabled_sources(self.settings)
        self.source_vars: dict[str, tk.BooleanVar] = {}
        for source_id, meta in DATA_SOURCES.items():
            row = ctk.CTkFrame(sources_frame, fg_color="transparent")
            row.pack(fill="x", padx=12, pady=2)
            var = tk.BooleanVar(value=enabled.get(source_id, True))
            self.source_vars[source_id] = var
            vpn_tag = " (VPN)" if meta.get("vpn_required") else ""
            ctk.CTkCheckBox(
                row,
                text=f"{meta['label']}{vpn_tag}",
                variable=var,
                command=self._on_source_toggle,
            ).pack(side="left")
            ctk.CTkLabel(
                row,
                text=meta.get("description", ""),
                text_color=MUTED,
                anchor="w",
            ).pack(side="left", padx=(12, 0))

        source_actions = ctk.CTkFrame(sources_frame, fg_color="transparent")
        source_actions.pack(fill="x", padx=12, pady=(8, 12))
        ctk.CTkButton(
            source_actions,
            text="Disable VPN-only sources",
            width=200,
            command=self._disable_vpn_only_sources,
        ).pack(side="left")
        ctk.CTkButton(
            source_actions,
            text="Enable all sources",
            width=160,
            command=self._enable_all_sources,
        ).pack(side="left", padx=8)
        self.sources_status_label = ctk.CTkLabel(
            source_actions,
            text=self._active_sources_summary(),
            text_color=MUTED,
            anchor="w",
        )
        self.sources_status_label.pack(side="left", padx=8)

        ctk.CTkButton(form, text="Save Settings", command=self._save_settings).pack(
            anchor="w", padx=8, pady=16
        )

        ctk.CTkLabel(
            form,
            text=f"Settings file: {app_data_dir() / 'settings.json'}",
            text_color=MUTED,
            anchor="w",
        ).pack(fill="x", padx=8, pady=8)

    def _apply_wallet_from_settings(self) -> None:
        wallet = self.wallet_service.get_pubkey() or self.settings.get("wallet", "")
        if wallet:
            self.wallet_entry.delete(0, "end")
            self.wallet_entry.insert(0, wallet)

    def _sync_wallet_ui(self) -> None:
        connected = self.wallet_service.is_connected()
        if connected:
            self.connect_wallet_button.pack_forget()
            self.disconnect_wallet_button.pack(side="left", padx=(0, 6), before=self.vpn_button)
            name = self.wallet_service.get_wallet_name() or "Wallet"
            short = self._short_pubkey(self.wallet_service.get_pubkey())
            self.connect_wallet_button.configure(text="Connected")
        else:
            self.disconnect_wallet_button.pack_forget()
            self.connect_wallet_button.pack(side="left", padx=(0, 6), before=self.vpn_button)
            self.connect_wallet_button.configure(text="Connect")
            name = ""
            short = ""
        if connected and short:
            self.status_label.configure(
                text=f"Wallet connected ({name}): {short}",
                text_color=SUCCESS,
            )

    @staticmethod
    def _short_pubkey(pubkey: str) -> str:
        pubkey = pubkey.strip()
        if len(pubkey) <= 12:
            return pubkey
        return f"{pubkey[:4]}…{pubkey[-4:]}"

    def _connect_wallet(self) -> None:
        draft = self._settings_from_form() if hasattr(self, "setting_entries") else self.settings
        self.wallet_service.refresh_settings(draft)
        started, message = self.wallet_service.start_connect_flow()
        if not started:
            messagebox.showwarning("Wallet Connect", message)
            return

        self.status_label.configure(
            text="Browser opened — approve wallet connect, then return here.",
            text_color=WARNING,
        )
        self._wallet_poll_deadline = datetime.now(timezone.utc) + timedelta(minutes=3)
        self._schedule_wallet_poll()

    def _schedule_wallet_poll(self) -> None:
        if self._wallet_poll_job:
            self.after_cancel(self._wallet_poll_job)
            self._wallet_poll_job = None
        self._wallet_poll_job = self.after(1000, self._wallet_poll_tick)

    def _wallet_poll_tick(self) -> None:
        session = self.wallet_service._load_session()
        pubkey = str(session.get("pubkey", "")).strip()
        if pubkey:
            self.wallet_service._session = session
            self.wallet_entry.delete(0, "end")
            self.wallet_entry.insert(0, pubkey)
            self.settings["wallet"] = pubkey
            self.settings["wallet_name"] = session.get("wallet_name", "")
            save_settings(self.settings)
            self._sync_wallet_ui()
            messagebox.showinfo(
                "Wallet Connected",
                f"Connected {session.get('wallet_name', 'wallet')}.\n\n{pubkey}",
            )
            return

        if self._wallet_poll_deadline and datetime.now(timezone.utc) < self._wallet_poll_deadline:
            self._schedule_wallet_poll()
            return

        self.wallet_service.stop_server()
        self.status_label.configure(
            text="Wallet connect timed out — try Connect again.",
            text_color=MUTED,
        )

    def _disconnect_wallet(self) -> None:
        self.wallet_service.disconnect()
        self.settings["wallet_name"] = ""
        save_settings(self.settings)
        self._sync_wallet_ui()
        self.status_label.configure(text="Wallet disconnected.", text_color=MUTED)

    def _save_settings(self) -> None:
        updated = self.settings.copy()
        for key, entry in self.setting_entries.items():
            value = entry.get().strip()
            if key in {
                "band_width_pct",
                "rebalance_edge_pct",
                "jupiter_slippage_bps",
                "auto_refresh_seconds",
                "estimate_rebalance_cost_usd",
                "estimate_swap_cost_usd",
                "skr_balance",
                "skr_staked",
                "skr_staking_apy_pct",
                "rotation_pilot_usd",
                "rotation_tranche_pct",
                "rotation_min_hours_between",
                "rotation_min_recovery_pct",
                "rotation_pause_below_usd",
                "rotation_take_profit_usd",
                "rotation_monitor_seconds",
                "orca_sol_deposit",
                "orca_auto_rebalance_seconds",
                "orca_auto_min_hours_between",
                "orca_auto_bypass_cooldown",
                "orca_tight_bands",
                "orca_tight_edge_pct",
                "orca_auto_rebalance_oob_only",
                "orca_monitor_all_pools",
                "orca_auto_live",
                "max_auto_trade_usd",
                "broadcast_skip_preflight",
                "orca_auto_route_best_dex",
                "ta_range_enabled",
                "ta_lookback_days",
                "ta_vol_multiplier",
                "ta_band_min_pct",
                "ta_band_max_pct",
                "skr_auto_deploy_to_band",
            }:
                try:
                    updated[key] = float(value) if "." in value else int(value)
                except ValueError:
                    updated[key] = self.settings.get(key)
            else:
                updated[key] = value

        strategy_types = [
            item.strip().upper()
            for item in self.strategy_types_var.get().split(",")
            if item.strip()
        ]
        updated["preferred_strategy_types"] = strategy_types or updated["preferred_strategy_types"]
        updated["theme"] = self.theme_menu.get()
        updated["risk_profile"] = self.risk_profile_menu.get()
        updated["enabled_sources"] = {
            source_id: bool(var.get()) for source_id, var in self.source_vars.items()
        }
        if "skr_balance" in updated:
            try:
                updated["skr_balance"] = float(updated["skr_balance"])
            except (TypeError, ValueError):
                updated["skr_balance"] = self.settings.get("skr_balance", 0)

        save_settings(updated)
        self.settings = updated
        self.portfolio_service.refresh_settings(updated)
        self.swap_service.refresh_settings(updated)
        self.advisor_service.refresh_settings(updated)
        self.rotation_service.refresh_settings(updated)
        self.staking_service.refresh_settings(updated)
        self.wallet_service.refresh_settings(updated)
        self.orca_service.refresh_settings(updated)
        self.orca_opener.refresh_settings(updated)
        self.wallet_transfer.refresh_settings(updated)
        self.wallet_capital.refresh_settings(updated)
        self.orca_auto.refresh_settings(updated)
        ctk.set_appearance_mode(updated.get("theme", "dark"))
        self._schedule_auto_refresh()
        self._schedule_rotation_monitor()
        self._schedule_orca_auto_rebalance()
        messagebox.showinfo("Settings", "Settings saved.")

    def refresh_data(self) -> None:
        if self._refreshing:
            return
        wallet = self.wallet_entry.get().strip()
        if not wallet:
            messagebox.showwarning("Wallet Required", "Enter a Solana wallet public key.")
            return

        self._refreshing = True
        self.refresh_button.configure(state="disabled")
        self.status_label.configure(text="Refreshing portfolio data...", text_color=WARNING)

        def worker() -> None:
            try:
                hot_wallet = self.hot_wallet.get_pubkey().strip()
                summary = self.portfolio_service.fetch_overview(
                    wallet,
                    hot_wallet=hot_wallet,
                )
                capital = self._fetch_capital_overview(hot_lp_usd=summary.orca_value_usd)
                self.after(0, lambda: self._on_refresh_complete(summary, capital, None))
            except Exception as exc:
                logger.exception("Refresh failed")
                self.after(0, lambda: self._on_refresh_complete(None, None, exc))

        threading.Thread(target=worker, daemon=True).start()

    def _on_refresh_complete(
        self,
        summary: PortfolioSummary | None,
        capital: CapitalOverview | None,
        error: Exception | None,
    ) -> None:
        self._refreshing = False
        self.refresh_button.configure(state="normal")

        if error:
            self.status_label.configure(
                text=f"Refresh failed: {error}",
                text_color=DANGER,
            )
            return

        assert summary is not None
        self.portfolio = summary
        self._render_capital_panel(capital)
        self._update_overview(summary)
        self._update_positions_table(summary)
        self._update_metrics_tab(summary)
        orca_count = len(summary.orca_positions)
        status = f"Updated {summary.fetched_at} — {orca_count} Orca band(s)"
        if summary.errors:
            status += f" — {len(summary.errors)} warning(s)"
        self.status_label.configure(text=status, text_color=SUCCESS)

    def _update_overview(self, summary: PortfolioSummary) -> None:
        self.card_labels["total_value"].configure(text=f"${summary.total_value_usd:,.2f}")
        self.card_labels["total_fees"].configure(text=f"${summary.total_fees_usd:,.2f}")
        self.card_labels["avg_apr_24h"].configure(text=f"{summary.average_apr_24h:.2f}%")
        self.card_labels["avg_apr"].configure(text=f"{summary.average_apr:.2f}%")
        self.card_labels["in_range"].configure(text=f"{summary.in_range_pct:.1f}%")
        position_count = len(summary.positions) + len(summary.orca_positions)
        self.card_labels["positions_count"].configure(text=str(position_count))

        self.overview_errors.configure(state="normal")
        self.overview_errors.delete("1.0", "end")
        if summary.errors:
            self.overview_errors.insert("end", "\n".join(summary.errors))
        self.overview_errors.configure(state="disabled")

        positions = sorted(
            summary.orca_positions,
            key=lambda row: (
                row.get("in_range"),
                -float(row.get("edge_pct", 0) or 0) if not row.get("in_range") else float(row.get("edge_pct", 0) or 0),
            ),
        )
        self._hot_positions_cache = positions
        self._render_hot_positions_panel(positions)

        for child in self.overview_positions_frame.winfo_children():
            child.destroy()

        if not positions:
            ctk.CTkLabel(
                self.overview_positions_frame,
                text="Bands appear in the Hot Wallet Positions panel above once funded.",
                text_color=MUTED,
                wraplength=900,
                justify="left",
            ).pack(anchor="w", padx=8, pady=8)
            return

        grid = ctk.CTkFrame(self.overview_positions_frame, fg_color="transparent")
        grid.pack(fill="x", padx=4, pady=4)
        for idx, row in enumerate(positions[:6]):
            cell = ctk.CTkFrame(grid, fg_color="transparent")
            cell.grid(row=idx // 2, column=idx % 2, padx=6, pady=6, sticky="nsew")
            grid.grid_columnconfigure(idx % 2, weight=1)
            self._make_visual_position_card(cell, row, pack_side="top")

    def _update_positions_table(self, summary: PortfolioSummary) -> None:
        for item in self.positions_tree.get_children():
            self.positions_tree.delete(item)

        for row in summary.orca_positions:
            address = str(row.get("address", "")).strip() or f"band-{len(self.positions_tree.get_children())}"
            in_range = "Yes" if row.get("in_range") else "No"
            self.positions_tree.insert(
                "",
                "end",
                iid=address,
                values=(
                    row.get("pair", "SOL/USDC"),
                    f"{float(row.get('lower_price', 0)):.2f}",
                    f"{float(row.get('upper_price', 0)):.2f}",
                    in_range,
                    f"{float(row.get('edge_pct', 0)):.1f}",
                    f"${float(row.get('value_usd', 0)):,.2f}",
                    f"${float(row.get('fees_usd', 0)):,.2f}",
                    f"{float(row.get('apr_24h', 0)):.2f}%",
                    f"{float(row.get('apr_7d', 0)):.2f}%",
                ),
            )
        self._sync_band_action_buttons()

    def _sync_band_action_buttons(self) -> None:
        if not hasattr(self, "bands_close_button"):
            return
        unlocked = self.hot_wallet.is_unlocked()
        has_row = bool(self.positions_tree.selection()) if hasattr(self, "positions_tree") else False
        state = "normal" if unlocked and has_row else "disabled"
        self.bands_close_button.configure(state=state)
        self.bands_reopen_button.configure(state=state)

    def _on_position_selected(self, _event: Any = None) -> None:
        selected = self.positions_tree.selection()
        if not selected or not self.portfolio:
            self._sync_band_action_buttons()
            return
        address = selected[0]
        row = next(
            (p for p in self.portfolio.orca_positions if str(p.get("address", "")) == address),
            None,
        )
        if not row:
            return
        edge_pct = float(self.settings.get("rebalance_edge_pct", 5.0))
        nearest_edge = float(row.get("edge_pct", 0) or 0)
        if not row.get("in_range"):
            rebalance_hint = "Out of bounds — close or rebalance from Orca LP tab."
        elif nearest_edge <= edge_pct:
            rebalance_hint = "Near edge — consider rebalancing soon."
        else:
            rebalance_hint = "Range looks comfortable."
        pool_addr = str(row.get("pool_address", "") or "").strip()
        pool_line = f"Pool: {row.get('pair', 'SOL/USDC')}"
        if pool_addr:
            pool_line += f" ({pool_addr[:8]}…)"
        detail = (
            f"{pool_line}\n"
            f"Position: {row.get('address', '—')}\n"
            f"In range: {'Yes' if row.get('in_range') else 'No (out of bounds)'}\n"
            f"Value ${float(row.get('value_usd', 0)):,.2f}  |  "
            f"Unclaimed fees ${float(row.get('fees_usd', 0)):,.2f}\n"
            f"Pool APR 24h: {float(row.get('apr_24h', 0)):.2f}%  |  "
            f"7d avg: {float(row.get('apr_7d', 0)):.2f}%\n"
            f"Range {float(row.get('lower_price', 0)):.2f}–{float(row.get('upper_price', 0)):.2f}  |  "
            f"Nearest edge: {nearest_edge:.2f}%  |  {rebalance_hint}"
        )
        self.position_detail_label.configure(text=detail)
        self._sync_band_action_buttons()

    def _update_metrics_tab(self, summary: PortfolioSummary) -> None:
        total_fees = summary.total_fees_usd + summary.total_rewards_usd
        rebalance_cost = self.settings.get("estimate_rebalance_cost_usd", 0.15)
        swap_cost = self.settings.get("estimate_swap_cost_usd", 0.05)
        band_count = max(len(summary.orca_positions), 1)
        estimated_costs = rebalance_cost * band_count + swap_cost
        net = total_fees - estimated_costs
        net_color = SUCCESS if net >= 0 else DANGER
        self.fees_summary_label.configure(
            text=(
                f"Fees+Rewards: ${total_fees:,.2f}  |  "
                f"Est. costs: ${estimated_costs:,.2f}  |  "
                f"Net: ${net:,.2f}"
            ),
            text_color=net_color,
        )

        pairs = [
            f"{row.get('pair', 'SOL/USDC')} ({str(row.get('address', ''))[:6]}...)"
            for row in summary.orca_positions
        ]
        if pairs:
            self.metrics_position_menu.configure(values=pairs)
            self.metrics_position_menu.set(pairs[0])
            self._update_metrics_chart(pairs[0])
        else:
            self.metrics_position_menu.configure(values=["No bands"])
            self.metrics_position_menu.set("No bands")
            self._clear_chart("No chart data")

    def _update_metrics_chart(self, selection: str) -> None:
        if not self.portfolio or not self.portfolio.orca_positions:
            self._clear_chart("No Orca bands to chart")
            return

        row = self.portfolio.orca_positions[0]
        for item in self.portfolio.orca_positions:
            label = f"{item.get('pair', 'SOL/USDC')} ({str(item.get('address', ''))[:6]}...)"
            if label == selection:
                row = item
                break

        prices = list(self.portfolio.orca_pool_price_history_7d or [])
        if not prices:
            self._clear_chart("No Orca pool price history")
            return

        lower = float(row.get("lower_price", 0) or 0)
        upper = float(row.get("upper_price", 0) or 0)
        lowers = [lower] * len(prices)
        uppers = [upper] * len(prices)

        self.ax.clear()
        self._style_chart_axes()
        x = list(range(len(prices)))
        self.ax.plot(x, prices, color=ACCENT, linewidth=2, label="Pool Price")
        self.ax.fill_between(x, lowers, uppers, color=SUCCESS, alpha=0.18, label="Your Band")
        self.ax.plot(x, lowers, color=SUCCESS, linestyle="--", linewidth=1)
        self.ax.plot(x, uppers, color=SUCCESS, linestyle="--", linewidth=1)
        tick_step = max(1, len(prices) // 6)
        tick_labels = [f"D-{len(prices) - i}" for i in range(0, len(prices), tick_step)]
        tick_positions = list(range(0, len(prices), tick_step))
        self.ax.set_xticks(tick_positions)
        self.ax.set_xticklabels(tick_labels)
        self.ax.set_title(
            f"{row.get('pair', 'SOL/USDC')} — 7d Pool Price vs Your Band",
            color="white",
        )
        self.ax.set_ylabel("Price", color=MUTED)
        self.ax.legend(loc="upper left", facecolor=CARD_BG, edgecolor=CARD_BG, labelcolor="white")
        self.figure.tight_layout()
        self.chart_canvas.draw()

    def _style_chart_axes(self) -> None:
        self.ax.set_facecolor(CARD_BG)
        self.ax.tick_params(colors=MUTED)
        for spine in self.ax.spines.values():
            spine.set_color("#334155")

    def _clear_chart(self, message: str) -> None:
        self.ax.clear()
        self._style_chart_axes()
        self.ax.text(
            0.5,
            0.5,
            message,
            ha="center",
            va="center",
            transform=self.ax.transAxes,
            color=MUTED,
        )
        self.chart_canvas.draw()

    def _fetch_swap_comparison(self) -> None:
        try:
            amount_value = float(self.swap_amount_entry.get().strip() or "1")
        except ValueError:
            messagebox.showwarning("Invalid Amount", "Enter a numeric amount.")
            return

        direction = self.swap_direction.get()
        slippage = int(self.settings.get("jupiter_slippage_bps", 50))
        if direction.startswith("SOL"):
            input_mint, output_mint = SOL_MINT, USDC_MINT
            amount = str(int(amount_value * 1_000_000_000))
            label = f"{amount_value} SOL → USDC"
        else:
            input_mint, output_mint = USDC_MINT, SOL_MINT
            amount = str(int(amount_value * 1_000_000))
            label = f"{amount_value} USDC → SOL"

        self.swap_recommendation_label.configure(
            text=f"Fetching live quotes for {label}...",
            text_color=WARNING,
        )
        draft = self._settings_from_form()
        self.swap_service.refresh_settings(draft)

        def worker() -> None:
            try:
                comparison = self.swap_service.compare(
                    input_mint=input_mint,
                    output_mint=output_mint,
                    amount_lamports=amount,
                    slippage_bps=slippage,
                    taker=self.wallet_entry.get().strip() or None,
                )
                self.after(0, lambda: self._show_swap_comparison(comparison, None))
            except Exception as exc:
                self.after(0, lambda: self._show_swap_comparison(None, exc))

        threading.Thread(target=worker, daemon=True).start()

    def _show_swap_comparison(
        self,
        comparison: SwapComparisonResult | None,
        error: Exception | None,
    ) -> None:
        for item in self.swap_tree.get_children():
            self.swap_tree.delete(item)

        if error or comparison is None:
            self.swap_recommendation_label.configure(
                text=f"Swap comparison failed: {error}",
                text_color=DANGER,
            )
            return

        if not comparison.quotes:
            extra = f" Errors: {'; '.join(comparison.errors)}" if comparison.errors else ""
            self.swap_recommendation_label.configure(
                text=f"No quotes returned.{extra} Connect Nord VPN for Kamino routers.",
                text_color=WARNING,
            )
            return

        _, output_decimals = (
            (comparison.output_symbol, 6)
            if comparison.output_symbol == "USDC"
            else (comparison.output_symbol, 9)
        )

        for index, quote in enumerate(comparison.quotes, start=1):
            min_out = self._format_token_amount(quote.out_amount_guaranteed, output_decimals)
            tag = "best" if quote.is_best else ""
            self.swap_tree.insert(
                "",
                "end",
                tags=(tag,),
                values=(
                    index,
                    quote.provider,
                    quote.venue,
                    quote.out_display,
                    min_out,
                    f"{quote.price_impact_pct:.3f}",
                    f"{quote.fee_bps:.1f}" if quote.fee_bps else "—",
                    quote.route_detail,
                ),
            )

        self.swap_tree.tag_configure("best", background="#1e3a5f", foreground="#93c5fd")
        self.swap_recommendation_label.configure(
            text=comparison.recommendation,
            text_color=SUCCESS,
        )

    @staticmethod
    def _format_token_amount(amount: int, decimals: int) -> str:
        value = amount / (10**decimals)
        return f"{value:,.6f}".rstrip("0").rstrip(".")

    def _generate_advisor_guidance(self) -> None:
        wallet = self.wallet_entry.get().strip()
        self.settings["risk_profile"] = self.risk_profile_menu.get()
        draft = self._settings_from_form()
        draft["risk_profile"] = self.risk_profile_menu.get()
        self.advisor_service.refresh_settings(draft)

        self.advisor_status_label.configure(text="Analyzing portfolio + SKR...", text_color=WARNING)
        self.advisor_text.configure(state="normal")
        self.advisor_text.delete("1.0", "end")
        self.advisor_text.insert("1.0", "Building guidance from live data...")
        self.advisor_text.configure(state="disabled")

        def worker() -> None:
            try:
                ctx = self.advisor_service.build_context(wallet, self.portfolio)
                report = self.advisor_service.generate_report(ctx, use_llm=True)
                self.after(0, lambda: self._show_advisor_report(report, None))
            except Exception as exc:
                self.after(0, lambda: self._show_advisor_report(None, exc))

        threading.Thread(target=worker, daemon=True).start()

    def _show_advisor_report(self, report: Any, error: Exception | None) -> None:
        self.advisor_text.configure(state="normal")
        self.advisor_text.delete("1.0", "end")
        if error or report is None:
            self.advisor_text.insert("1.0", f"Guidance failed: {error}")
            self.advisor_status_label.configure(text="Failed", text_color=DANGER)
        else:
            sections = [
                ("═══ SUMMARY ═══", report.summary),
                ("═══ SKR ROTATION PLAN ═══", report.skr_rotation),
                ("═══ CLMM GUIDANCE ═══", report.clmm_guidance),
                ("═══ SWAP ROUTING ═══", report.swap_guidance),
                ("═══ ACTION ITEMS ═══", "\n".join(f"  • {item}" for item in report.action_items)),
            ]
            if report.llm_narrative:
                sections.append(("═══ AI NARRATIVE ═══", report.llm_narrative))
            sections.append(("═══ RISKS ═══", report.risks))
            body = "\n\n".join(f"{title}\n{content}" for title, content in sections)
            self.advisor_text.insert("1.0", body)
            llm_note = " + AI" if report.used_llm else " (rules-based; add API key for AI narrative)"
            self.advisor_status_label.configure(
                text=f"Updated {report.generated_at}{llm_note}",
                text_color=SUCCESS,
            )
        self.advisor_text.configure(state="disabled")

    def _active_sources_summary(self) -> str:
        enabled = merge_enabled_sources(self._current_enabled_sources())
        active = [DATA_SOURCES[key]["label"] for key in DATA_SOURCES if enabled.get(key)]
        if not active:
            return "No sources enabled."
        return f"{len(active)} active: {', '.join(active)}"

    def _current_enabled_sources(self) -> dict[str, Any]:
        if hasattr(self, "source_vars") and self.source_vars:
            return {source_id: bool(var.get()) for source_id, var in self.source_vars.items()}
        return merge_enabled_sources(self.settings)

    def _on_source_toggle(self) -> None:
        if hasattr(self, "sources_status_label"):
            self.sources_status_label.configure(text=self._active_sources_summary())

    def _disable_vpn_only_sources(self) -> None:
        for source_id in vpn_only_source_ids():
            if source_id in self.source_vars:
                self.source_vars[source_id].set(False)
        self._on_source_toggle()

    def _enable_all_sources(self) -> None:
        for var in self.source_vars.values():
            var.set(True)
        self._on_source_toggle()

    def _set_vpn_indicator(self, active: bool | None, checking: bool = False) -> None:
        if checking:
            self.vpn_button.configure(
                text="VPN …",
                fg_color="#374151",
                hover_color="#4b5563",
            )
            return
        if active is True:
            self.vpn_button.configure(
                text="✓ VPN",
                fg_color=SUCCESS,
                hover_color="#16a34a",
            )
        elif active is False:
            self.vpn_button.configure(
                text="✗ VPN",
                fg_color=DANGER,
                hover_color="#dc2626",
            )
        else:
            self.vpn_button.configure(
                text="VPN ?",
                fg_color="#374151",
                hover_color="#4b5563",
            )

    def _check_vpn_status(self, update_status_bar: bool = True) -> None:
        if self._vpn_checking:
            return
        self._vpn_checking = True
        self._set_vpn_indicator(None, checking=True)
        if update_status_bar:
            self.status_label.configure(text="Checking VPN / Kamino reachability...", text_color=MUTED)

        draft_settings = self._settings_from_form() if hasattr(self, "setting_entries") else self.settings
        self.portfolio_service.refresh_settings(draft_settings)

        def worker() -> None:
            ok, message = self.portfolio_service.test_kamino_connection()
            self._vpn_active = ok

            def finish() -> None:
                self._vpn_checking = False
                self._set_vpn_indicator(ok)
                color = SUCCESS if ok else WARNING
                if hasattr(self, "kamino_test_label"):
                    self.kamino_test_label.configure(text=message, text_color=color)
                if update_status_bar:
                    prefix = "VPN active — Kamino reachable" if ok else "VPN inactive — Kamino blocked"
                    self.status_label.configure(text=f"{prefix}: {message}", text_color=color)

            self.after(0, finish)

        threading.Thread(target=worker, daemon=True).start()

    def _check_kamino_on_startup(self) -> None:
        self._check_vpn_status(update_status_bar=True)

    def _settings_from_form(self) -> dict[str, Any]:
        draft = self.settings.copy()
        for key, entry in self.setting_entries.items():
            draft[key] = entry.get().strip()
        return draft

    def _test_kamino_connection(self) -> None:
        self.kamino_test_label.configure(text="Testing Kamino API...", text_color=WARNING)
        draft_settings = self._settings_from_form()
        self.portfolio_service.refresh_settings(draft_settings)
        self.swap_service.refresh_settings(draft_settings)
        self.advisor_service.refresh_settings(draft_settings)

        def worker() -> None:
            ok, message = self.portfolio_service.test_kamino_connection()
            self._vpn_active = ok
            color = SUCCESS if ok else DANGER

            def finish() -> None:
                self._set_vpn_indicator(ok)
                self.kamino_test_label.configure(text=message, text_color=color)
                if not ok:
                    messagebox.showwarning(
                        "Kamino Connection",
                        f"{message}\n\n{KAMINO_VPN_HINT}\n\n"
                        "Tip: use **Disable VPN-only sources** below to use Jupiter/DexScreener without VPN.",
                    )

            self.after(0, finish)

        threading.Thread(target=worker, daemon=True).start()

    def _schedule_auto_refresh(self) -> None:
        if self._refresh_job:
            self.after_cancel(self._refresh_job)
            self._refresh_job = None
        interval_ms = int(self.settings.get("auto_refresh_seconds", 300)) * 1000
        if interval_ms > 0:
            self._refresh_job = self.after(interval_ms, self._auto_refresh_tick)

    def _auto_refresh_tick(self) -> None:
        if self.wallet_entry.get().strip():
            self.refresh_data()
        self._schedule_auto_refresh()

    def _schedule_rotation_monitor(self) -> None:
        if self._rotation_job:
            self.after_cancel(self._rotation_job)
            self._rotation_job = None
        if not int(self.settings.get("rotation_enabled", 1)):
            return
        interval_ms = int(self.settings.get("rotation_monitor_seconds", 300)) * 1000
        if interval_ms > 0:
            self._rotation_job = self.after(interval_ms, self._rotation_monitor_tick)

    def _rotation_monitor_tick(self) -> None:
        self._run_rotation_strategy(quiet=True)
        self._schedule_rotation_monitor()

    def _effective_skr_balance(self, draft: dict[str, Any], staking_snapshot: Any = None) -> float:
        if staking_snapshot and staking_snapshot.staked_skr > 0:
            return float(staking_snapshot.staked_skr) + float(staking_snapshot.liquid_skr or 0)
        manual_staked = float(draft.get("skr_staked", 0) or 0)
        if manual_staked > 0:
            return manual_staked + float(draft.get("skr_balance", 0) or 0)
        return float(draft.get("skr_balance", 0) or 0)

    def _refresh_skr_staking(self) -> None:
        self.staking_status_label.configure(text="Loading Guardian stake...", text_color=WARNING)
        draft = self._settings_from_form()
        self.staking_service.refresh_settings(draft)
        wallet = draft.get("wallet", "").strip()

        def worker() -> None:
            try:
                snapshot = self.staking_service.fetch_snapshot(wallet)
                price = 0.0
                tranche_skr = 0.0
                tranche_usd = 0.0
                rotation_signal = ""
                if snapshot.staked_skr > 0 or snapshot.liquid_skr > 0:
                    eval_hint = self.rotation_service.evaluate(self._effective_skr_balance(draft, snapshot))
                    price = eval_hint.consensus_price_usd
                    tranche_skr = eval_hint.tranche_skr
                    tranche_usd = eval_hint.tranche_usd
                    rotation_signal = eval_hint.signal
                unstake_rec = self.staking_service.recommend_unstake(
                    snapshot,
                    price,
                    rotation_tranche_skr=tranche_skr,
                    rotation_tranche_usd=tranche_usd,
                    rotation_signal=rotation_signal,
                )
                self.after(0, lambda: self._show_staking_snapshot(snapshot, unstake_rec, None))
            except Exception as exc:
                self.after(0, lambda: self._show_staking_snapshot(None, None, exc))

        threading.Thread(target=worker, daemon=True).start()

    def _show_staking_snapshot(self, snapshot: Any, unstake_rec: Any, error: Exception | None) -> None:
        if error or snapshot is None:
            self.staking_status_label.configure(
                text=f"Staking error: {error}",
                text_color=DANGER,
            )
            return

        self._last_staking_snapshot = snapshot
        self._last_unstake_rec = unstake_rec
        source_note = "live API" if snapshot.source == "api" else "manual settings"
        self.staking_status_label.configure(
            text=f"{snapshot.guardian_name} | {snapshot.apy_pct:.1f}% APY ({source_note})",
            text_color=SUCCESS if snapshot.source == "api" else WARNING,
        )

        reward_lines = ""
        if snapshot.recent_rewards:
            reward_lines = " | Recent: " + ", ".join(
                f"{entry.date}: {entry.amount_skr:,.2f}" for entry in snapshot.recent_rewards[:3]
            )

        self.staking_summary_label.configure(
            text=(
                f"Staked {snapshot.staked_skr:,.2f} SKR | Liquid {snapshot.liquid_skr:,.2f} SKR | "
                f"Est. annual {snapshot.estimated_annual_skr:,.0f} SKR | "
                f"Total rewards {snapshot.total_rewards_skr:,.2f} SKR{reward_lines}"
            ),
        )

        if unstake_rec:
            body = "\n".join(
                [
                    "═══ UNSTAKE TO START MOVING ═══",
                    unstake_rec.headline,
                    unstake_rec.detail,
                    unstake_rec.orca_note,
                    "",
                    f"Recommended unstake: {unstake_rec.recommended_unstake_skr:,.0f} SKR "
                    f"(~${unstake_rec.recommended_unstake_usd:,.2f})",
                    f"Keep staked: {unstake_rec.keep_staked_skr:,.0f} SKR",
                    unstake_rec.opportunity_cost_note,
                    "",
                    "── Warnings ──",
                    *unstake_rec.warnings,
                    "",
                    "── Steps ──",
                    *unstake_rec.action_steps,
                    "",
                    f"Updated {snapshot.fetched_at}",
                ]
            )
            self.strategy_detail.configure(state="normal")
            self.strategy_detail.delete("1.0", "end")
            self.strategy_detail.insert("1.0", body)
            self.strategy_detail.configure(state="disabled")

        if snapshot.errors:
            self.staking_status_label.configure(
                text=self.staking_status_label.cget("text") + " | " + "; ".join(snapshot.errors),
                text_color=WARNING,
            )

    def _toggle_skr_auto_deploy(self) -> None:
        enabled = bool(self.skr_auto_deploy_switch.get())
        self.settings["skr_auto_deploy_to_band"] = 1 if enabled else 0
        save_settings(self.settings)
        self.orca_auto.refresh_settings(self.settings)

    def _toggle_orca_live(self) -> None:
        enabled = bool(self.orca_live_switch.get())
        self.settings["orca_auto_live"] = 1 if enabled else 0
        save_settings(self.settings)
        self.orca_auto.refresh_settings(self.settings)
        if hasattr(self, "_sync_hot_wallet_ui"):
            self._sync_hot_wallet_ui()
        if enabled:
            messagebox.showwarning(
                "Live Execution",
                "Live mode ON — auto actions will sign and broadcast real transactions "
                f"up to your ${float(self.settings.get('max_auto_trade_usd', 500)):,.0f} cap.",
            )

    def _save_skr_cost_basis(self) -> None:
        def _num(entry: Any, fallback: float) -> float:
            try:
                return float(entry.get().strip())
            except (ValueError, AttributeError):
                return fallback
        self.settings["skr_cost_basis_usd"] = _num(
            self.skr_cost_basis_entry, float(self.settings.get("skr_cost_basis_usd", 0) or 0)
        )
        self.settings["skr_min_profit_pct"] = _num(
            self.skr_min_profit_entry, float(self.settings.get("skr_min_profit_pct", 20) or 0)
        )
        save_settings(self.settings)
        self.rotation_service.refresh_settings(self.settings)
        self.orca_auto.refresh_settings(self.settings)
        self._render_skr_chart()
        if getattr(self, "_last_rotation_eval", None) is not None:
            self.strategy_signal_label.configure(
                text="Cost basis saved — re-run Strategy Check to re-evaluate.",
                text_color=MUTED,
            )

    def _good_sell_price(self) -> float:
        basis = float(self.settings.get("skr_cost_basis_usd", 0) or 0)
        min_profit = float(self.settings.get("skr_min_profit_pct", 0) or 0)
        take_profit = float(self.settings.get("rotation_take_profit_usd", 0) or 0)
        thresholds = [v for v in (take_profit, basis * (1 + min_profit / 100) if basis > 0 else 0) if v > 0]
        return min(thresholds) if thresholds else 0.0

    def _render_skr_chart(self) -> None:
        if not hasattr(self, "skr_ax"):
            return
        ax = self.skr_ax
        ax.clear()
        ax.set_facecolor("#111827")
        state = load_rotation_state()
        history = state.get("price_history", []) or []
        prices = [float(p.get("price", 0) or 0) for p in history if float(p.get("price", 0) or 0) > 0]

        if len(prices) >= 2:
            ax.plot(range(len(prices)), prices, color="#38bdf8", linewidth=1.6, label="SKR price")
        elif prices:
            ax.axhline(prices[0], color="#38bdf8", linewidth=1.4, label="SKR price")
        else:
            ax.text(0.5, 0.5, "Run Strategy Check to build price history",
                    ha="center", va="center", color="#9ca3af", transform=ax.transAxes)

        basis = float(self.settings.get("skr_cost_basis_usd", 0) or 0)
        pause = float(self.settings.get("rotation_pause_below_usd", 0) or 0)
        rolling_low = float(state.get("rolling_low_usd", 0) or 0)
        good_sell = self._good_sell_price()
        ref_lines = [
            (basis, "#f59e0b", f"Avg cost ${basis:.6f}"),
            (good_sell, "#22c55e", f"Good sell ≥ ${good_sell:.6f}"),
            (pause, "#ef4444", f"Pause floor ${pause:.6f}"),
            (rolling_low, "#6b7280", f"Rolling low ${rolling_low:.6f}"),
        ]
        for value, color, label in ref_lines:
            if value and value > 0:
                style = "--" if color == "#6b7280" else "-"
                ax.axhline(value, color=color, linewidth=1.1, linestyle=style, label=label)
        if good_sell > 0 and prices:
            top = max(max(prices), good_sell) * 1.02
            ax.axhspan(good_sell, top, color="#22c55e", alpha=0.08)

        ax.tick_params(colors="#9ca3af", labelsize=8)
        for spine in ax.spines.values():
            spine.set_color("#374151")
        ax.set_ylabel("USD", color="#9ca3af", fontsize=8)
        ax.legend(loc="upper left", fontsize=7, facecolor="#1f2937",
                  edgecolor="#374151", labelcolor="#e5e7eb")
        self.skr_figure.tight_layout()
        self.skr_canvas.draw()

    def _run_rotation_strategy(self, quiet: bool = False) -> None:
        if not quiet:
            self.strategy_signal_label.configure(text="Checking SKR price...", text_color=WARNING)
        draft = self._settings_from_form()
        self.rotation_service.refresh_settings(draft)
        self.staking_service.refresh_settings(draft)

        def worker() -> None:
            try:
                wallet = draft.get("wallet", "").strip()
                staking_snapshot = self.staking_service.fetch_snapshot(wallet)
                skr_balance = self._effective_skr_balance(draft, staking_snapshot)
                evaluation = self.rotation_service.evaluate(skr_balance)
                unstake_rec = self.staking_service.recommend_unstake(
                    staking_snapshot,
                    evaluation.consensus_price_usd,
                    rotation_tranche_skr=evaluation.tranche_skr,
                    rotation_tranche_usd=evaluation.tranche_usd,
                    rotation_signal=evaluation.signal,
                )
                self.after(
                    0,
                    lambda: self._show_rotation_evaluation(
                        evaluation, None, quiet, staking_snapshot, unstake_rec
                    ),
                )
            except Exception as exc:
                self.after(0, lambda: self._show_rotation_evaluation(None, exc, quiet))

        threading.Thread(target=worker, daemon=True).start()

    def _show_rotation_evaluation(
        self,
        evaluation: Any,
        error: Exception | None,
        quiet: bool,
        staking_snapshot: Any = None,
        unstake_rec: Any = None,
    ) -> None:
        if error or evaluation is None:
            if not quiet:
                self.strategy_signal_label.configure(text=f"Error: {error}", text_color=DANGER)
            return

        self._last_rotation_eval = evaluation
        if staking_snapshot is not None:
            self._last_staking_snapshot = staking_snapshot
            self._last_unstake_rec = unstake_rec
            source_note = "live API" if staking_snapshot.source == "api" else "manual settings"
            self.staking_status_label.configure(
                text=f"{staking_snapshot.guardian_name} | {staking_snapshot.apy_pct:.1f}% APY ({source_note})",
                text_color=SUCCESS if staking_snapshot.source == "api" else WARNING,
            )
            self.staking_summary_label.configure(
                text=(
                    f"Staked {staking_snapshot.staked_skr:,.2f} SKR | Liquid {staking_snapshot.liquid_skr:,.2f} SKR | "
                    f"Total position {staking_snapshot.staked_skr + staking_snapshot.liquid_skr:,.2f} SKR | "
                    f"Est. annual {staking_snapshot.estimated_annual_skr:,.0f} SKR"
                ),
            )
        colors = {
            "SELL_TRANCHE": SUCCESS,
            "HOLD": WARNING,
            "PAUSE": DANGER,
            "DONE": MUTED,
        }
        color = colors.get(evaluation.signal, "white")
        self.strategy_signal_label.configure(
            text=f"{evaluation.signal}: {evaluation.headline}",
            text_color=color,
        )

        price_bits = [
            f"{item['source']}: ${item['price']:.6f}"
            + (f" ({item['change_24h']:+.1f}% 24h)" if item.get("change_24h") is not None else "")
            for item in evaluation.prices
        ]
        self.strategy_price_label.configure(
            text=f"Consensus ${evaluation.consensus_price_usd:.6f} | " + " | ".join(price_bits),
        )
        self._render_skr_chart()

        vault = evaluation.vault
        vault_text = (
            f"{vault.pair} — {vault.strategy_address}\n"
            f"TVL ${vault.tvl_usd:,.0f} | APR {vault.apr_7d:.1f}% | {vault.reason}"
            if vault
            else "No vault recommendation"
        )

        staking_lines: list[str] = []
        if unstake_rec:
            staking_lines = [
                "═══ UNSTAKE TO START MOVING ═══",
                unstake_rec.headline,
                unstake_rec.detail,
                unstake_rec.orca_note,
                (
                    f"Recommended unstake: {unstake_rec.recommended_unstake_skr:,.0f} SKR "
                    f"(~${unstake_rec.recommended_unstake_usd:,.2f}) | "
                    f"Keep staked: {unstake_rec.keep_staked_skr:,.0f} SKR"
                ),
                unstake_rec.opportunity_cost_note,
                "",
            ]

        body = "\n".join(
            [
                *staking_lines,
                "═══ ROTATION SIGNAL ═══",
                evaluation.detail,
                "",
                f"Suggested tranche: {evaluation.tranche_skr:,.0f} SKR (~${evaluation.tranche_usd:,.2f})",
                evaluation.state_summary,
                "",
                "── Swap routing ──",
                evaluation.swap_note or "Run Metrics → Compare Live Quotes when tranche is ready.",
                "",
                "── Vault deployment ──",
                vault_text,
                "",
                "── Action steps ──",
                *evaluation.action_steps,
                "",
                f"Updated {evaluation.fetched_at}",
            ]
        )

        self.strategy_detail.configure(state="normal")
        self.strategy_detail.delete("1.0", "end")
        self.strategy_detail.insert("1.0", body)
        self.strategy_detail.configure(state="disabled")

        if evaluation.signal == "SELL_TRANCHE" and not quiet:
            messagebox.showinfo(
                "SKR Tranche Ready",
                f"{evaluation.headline}\n\n~{evaluation.tranche_skr:,.0f} SKR (~${evaluation.tranche_usd:,.2f})\n\n"
                "Execute swap + vault deposit in your wallet, then Mark Tranche Done.",
            )

    def _mark_rotation_tranche(self) -> None:
        if not self._last_rotation_eval:
            messagebox.showwarning("No Strategy Run", "Run Strategy Check first.")
            return
        evaluation = self._last_rotation_eval
        if evaluation.signal != "SELL_TRANCHE":
            messagebox.showwarning(
                "No Sell Signal",
                f"Current signal is {evaluation.signal}. Only mark done after executing a tranche.",
            )
            return

        vault_addr = evaluation.vault.strategy_address if evaluation.vault else ""
        self.rotation_service.mark_tranche_executed(
            skr_amount=evaluation.tranche_skr,
            price_usd=evaluation.consensus_price_usd,
            usdc_received=evaluation.tranche_usd,
            vault_address=vault_addr,
            notes=evaluation.swap_note,
        )
        messagebox.showinfo("Logged", "Tranche recorded. Running next strategy check...")
        self._run_rotation_strategy()

    def _prompt_hot_wallet_password(self, title: str) -> str:
        dialog = ctk.CTkInputDialog(text="Enter hot wallet password:", title=title)
        return str(dialog.get_input() or "").strip()

    def _sync_hot_wallet_ui(self) -> None:
        if not hasattr(self, "orca_hot_wallet_label"):
            return
        pubkey = self.hot_wallet.get_pubkey()
        if not pubkey:
            self.orca_hot_wallet_label.configure(
                text="Hot wallet: not set up — generate or import, then fund with band SOL.",
                text_color=MUTED,
            )
            return

        lock_state = "UNLOCKED" if self.hot_wallet.is_unlocked() else "locked"
        auto_on = int(self.settings.get("orca_auto_rebalance_enabled", 0))
        state = load_orca_auto_state()
        last = str(state.get("last_at", "")).strip() or "never"
        last_action = str(state.get("last_action", "")).strip() or "—"
        live_mode = "LIVE" if int(self.settings.get("orca_auto_live", 0)) else "dry-run"
        cap = float(self.settings.get("max_auto_trade_usd", 500) or 0)
        interval = int(self.settings.get("orca_auto_rebalance_seconds", 300) or 300)
        cooldown_h = float(self.settings.get("orca_auto_min_hours_between", 1) or 0)
        bypass = "ON" if int(self.settings.get("orca_auto_bypass_cooldown", 0)) else "off"
        tight = "ON" if int(self.settings.get("orca_tight_bands", 0)) else "off"
        edge = (
            float(self.settings.get("orca_tight_edge_pct", 2.0) or 2.0)
            if int(self.settings.get("orca_tight_bands", 0))
            else float(self.settings.get("rebalance_edge_pct", 5.0) or 5.0)
        )
        oob_only = "ON" if int(self.settings.get("orca_auto_rebalance_oob_only", 1)) else "off"
        costs = rebalance_cost_summary()
        self.orca_hot_wallet_label.configure(
            text=(
                f"Hot wallet: {pubkey}\n"
                f"Status: {lock_state}  |  Auto-rebalance: {'ON' if auto_on else 'off'} ({live_mode}, cap ${cap:,.0f})\n"
                f"Timing: every {interval}s  |  cooldown {cooldown_h:g}h (override {bypass})  |  "
                f"tight bands {tight}  |  edge trigger {edge:g}%  |  OOB-only {oob_only}\n"
                f"Last auto action: {last_action} at {last}\n"
                f"Rebalances: {costs['count']}  |  Cost to rebalance: ${costs['total_cost_usd']:,.2f}  |  "
                f"Fees harvested: ${costs['total_fees_usd']:,.2f}  |  Net: ${costs['net_usd']:,.2f}"
            ),
            text_color=SUCCESS if self.hot_wallet.is_unlocked() else WARNING,
        )
        if pubkey and pubkey != str(self.settings.get("orca_hot_wallet_pubkey", "")).strip():
            self.settings["orca_hot_wallet_pubkey"] = pubkey
            save_settings(self.settings)
        self._render_hot_positions_panel(self._hot_positions_cache)
        self._sync_capital_hot_wallet_controls()
        self._refresh_cost_panel()

    def _refresh_cost_panel(self) -> None:
        if not hasattr(self, "orca_cost_box"):
            return
        costs = rebalance_cost_summary()
        self.orca_cost_summary.configure(
            text=(
                f"{costs['count']} rebalances  |  Cost to rebalance: ${costs['total_cost_usd']:,.2f}  |  "
                f"Fees harvested: ${costs['total_fees_usd']:,.2f}  |  "
                f"Net: ${costs['net_usd']:,.2f}"
            ),
            text_color=SUCCESS if costs["net_usd"] >= 0 else WARNING,
        )
        header = f"{'Time (UTC)':<22}{'Action':<16}{'Cost $':>9}{'Fees $':>9}{'Notional $':>12}  Detail"
        lines = [header, "-" * len(header)]
        recent = costs.get("recent", [])
        if not recent:
            lines.append("No auto actions yet — costs appear here after the first rebalance/create.")
        for row in recent:
            at = str(row.get("at", ""))[:21]
            kind = str(row.get("kind", ""))[:15]
            cost = float(row.get("cost_usd", 0) or 0)
            fees = float(row.get("fees_harvested_usd", 0) or 0)
            notional = float(row.get("notional_usd", 0) or 0)
            detail = str(row.get("detail", ""))[:40]
            lines.append(f"{at:<22}{kind:<16}{cost:>9.2f}{fees:>9.2f}{notional:>12.2f}  {detail}")
        self.orca_cost_box.configure(state="normal")
        self.orca_cost_box.delete("1.0", "end")
        self.orca_cost_box.insert("1.0", "\n".join(lines))
        self.orca_cost_box.configure(state="disabled")

    def _hot_wallet_generate(self) -> None:
        if self.hot_wallet.has_wallet():
            if not messagebox.askyesno(
                "Replace Hot Wallet",
                "A hot wallet already exists. Replace it? Fund the new address after replacing.",
            ):
                return
        password = self._prompt_hot_wallet_password("Hot Wallet Password")
        if not password:
            return
        confirm = self._prompt_hot_wallet_password("Confirm Password")
        if password != confirm:
            messagebox.showerror("Hot Wallet", "Passwords do not match.")
            return
        ok, message = self.hot_wallet.generate_and_save(password)
        if not ok:
            messagebox.showerror("Hot Wallet", message)
            return
        self._sync_hot_wallet_ui()
        self._sync_capital_hot_wallet_controls()
        messagebox.showinfo(
            "Hot Wallet Created",
            f"New hot wallet:\n{message}\n\n"
            "Send ~$500 SOL from Jupiter to this address for the band.\n"
            "Keep this password — unlock after each app restart.",
        )

    def _hot_wallet_import(self) -> None:
        secret_dialog = ctk.CTkInputDialog(
            text="Paste base58 private key (from Jupiter export):",
            title="Import Hot Wallet",
        )
        secret = str(secret_dialog.get_input() or "").strip()
        if not secret:
            return
        password = self._prompt_hot_wallet_password("Encrypt With Password")
        if not password:
            return
        ok, message = self.hot_wallet.import_base58_and_save(secret, password)
        if not ok:
            messagebox.showerror("Hot Wallet", message)
            return
        self._sync_hot_wallet_ui()
        self._sync_capital_hot_wallet_controls()
        messagebox.showinfo("Hot Wallet Imported", f"Saved hot wallet:\n{message}")

    def _hot_wallet_unlock(self) -> None:
        if not self.hot_wallet.has_wallet():
            messagebox.showwarning("Hot Wallet", "Generate or import a hot wallet first.")
            return
        password = self._prompt_hot_wallet_password("Unlock Hot Wallet")
        if not password:
            return
        ok, message = self.hot_wallet.unlock(password)
        if not ok:
            messagebox.showerror("Hot Wallet", message)
            return
        self._sync_hot_wallet_ui()
        self._schedule_orca_auto_rebalance()
        self._update_orca_position_menu(self._orca_snapshot)
        self._sync_band_action_buttons()
        self._sync_capital_hot_wallet_controls()
        self.orca_status_label.configure(text="Hot wallet unlocked — auto-rebalance ready.", text_color=SUCCESS)

    def _hot_wallet_lock(self) -> None:
        self.hot_wallet.lock()
        self._sync_hot_wallet_ui()
        self._update_orca_position_menu(self._orca_snapshot)
        self._sync_band_action_buttons()
        self._sync_capital_hot_wallet_controls()
        self.orca_status_label.configure(text="Hot wallet locked.", text_color=MUTED)

    def _hot_wallet_remove(self) -> None:
        if not self.hot_wallet.has_wallet():
            return
        if not messagebox.askyesno(
            "Remove Hot Wallet",
            "Delete the encrypted hot wallet from this PC? Your on-chain funds are unaffected.",
        ):
            return
        self.hot_wallet.delete_wallet()
        self.settings["orca_hot_wallet_pubkey"] = ""
        save_settings(self.settings)
        self._sync_hot_wallet_ui()
        self._sync_capital_hot_wallet_controls()

    def _orca_runtime_settings(self) -> dict[str, Any]:
        draft = self._settings_from_form() if hasattr(self, "setting_entries") else self.settings.copy()
        if hasattr(self, "orca_auto_interval_entry"):
            raw = self.orca_auto_interval_entry.get().strip()
            try:
                draft["orca_auto_rebalance_seconds"] = max(30, int(float(raw)))
            except ValueError:
                pass
        if hasattr(self, "orca_auto_cooldown_entry"):
            raw = self.orca_auto_cooldown_entry.get().strip()
            try:
                draft["orca_auto_min_hours_between"] = max(0.0, float(raw))
            except ValueError:
                pass
        if hasattr(self, "orca_bypass_cooldown_switch"):
            draft["orca_auto_bypass_cooldown"] = 1 if self.orca_bypass_cooldown_switch.get() else 0
        if hasattr(self, "orca_tight_bands_switch"):
            draft["orca_tight_bands"] = 1 if self.orca_tight_bands_switch.get() else 0
        if hasattr(self, "orca_edge_entry"):
            raw = self.orca_edge_entry.get().strip()
            try:
                edge = max(0.1, float(raw))
                if int(draft.get("orca_tight_bands", 0)):
                    draft["orca_tight_edge_pct"] = edge
                else:
                    draft["rebalance_edge_pct"] = edge
            except ValueError:
                pass
        if hasattr(self, "orca_sol_deposit_entry"):
            raw = self.orca_sol_deposit_entry.get().strip()
            try:
                draft["orca_sol_deposit"] = float(raw or 0)
            except ValueError:
                pass
        if hasattr(self, "orca_oob_only_switch"):
            draft["orca_auto_rebalance_oob_only"] = 1 if self.orca_oob_only_switch.get() else 0
        return draft

    def _save_orca_rebalance_timing(self) -> None:
        draft = self._orca_runtime_settings()
        self.settings.update(
            {
                "orca_auto_rebalance_seconds": int(draft.get("orca_auto_rebalance_seconds", 300)),
                "orca_auto_min_hours_between": float(draft.get("orca_auto_min_hours_between", 1)),
                "orca_auto_bypass_cooldown": int(draft.get("orca_auto_bypass_cooldown", 0)),
            }
        )
        save_settings(self.settings)
        self.orca_auto.refresh_settings(self.settings)
        self._schedule_orca_auto_rebalance()
        self._sync_hot_wallet_ui()
        bypass = bool(self.settings.get("orca_auto_bypass_cooldown"))
        self.orca_status_label.configure(
            text=(
                f"Timing saved — check every {self.settings['orca_auto_rebalance_seconds']}s, "
                f"cooldown {self.settings['orca_auto_min_hours_between']:g}h"
                + (" (override ON)" if bypass else "")
            ),
            text_color=SUCCESS,
        )

    def _toggle_orca_bypass_cooldown(self) -> None:
        self.settings["orca_auto_bypass_cooldown"] = (
            1 if self.orca_bypass_cooldown_switch.get() else 0
        )
        save_settings(self.settings)
        self.orca_auto.refresh_settings(self.settings)
        self._sync_hot_wallet_ui()

    def _toggle_orca_oob_only(self) -> None:
        self.settings["orca_auto_rebalance_oob_only"] = (
            1 if self.orca_oob_only_switch.get() else 0
        )
        save_settings(self.settings)
        self.orca_auto.refresh_settings(self.settings)
        self._sync_hot_wallet_ui()

    def _toggle_orca_tight_bands(self) -> None:
        enabled = bool(self.orca_tight_bands_switch.get())
        self.settings["orca_tight_bands"] = 1 if enabled else 0
        save_settings(self.settings)
        if hasattr(self, "orca_edge_entry"):
            self.orca_edge_entry.delete(0, "end")
            if enabled:
                self.orca_edge_entry.insert(
                    0, str(float(self.settings.get("orca_tight_edge_pct", 2.0) or 2.0))
                )
            else:
                self.orca_edge_entry.insert(
                    0, str(float(self.settings.get("rebalance_edge_pct", 5.0) or 5.0))
                )
        self.orca_service.refresh_settings(self.settings)
        self.orca_auto.refresh_settings(self.settings)
        self._sync_hot_wallet_ui()
        self.orca_status_label.configure(
            text="Tight bands ON — refresh Orca data to recompute range."
            if enabled
            else "Tight bands OFF — refresh Orca data to recompute range.",
            text_color=WARNING,
        )

    def _save_orca_band_trigger(self) -> None:
        draft = self._orca_runtime_settings()
        if int(draft.get("orca_tight_bands", 0)):
            self.settings["orca_tight_edge_pct"] = float(draft.get("orca_tight_edge_pct", 2.0))
        else:
            self.settings["rebalance_edge_pct"] = float(draft.get("rebalance_edge_pct", 5.0))
        self.settings["orca_tight_bands"] = int(draft.get("orca_tight_bands", 0))
        save_settings(self.settings)
        self.orca_service.refresh_settings(self.settings)
        self.orca_auto.refresh_settings(self.settings)
        self._sync_hot_wallet_ui()
        self.orca_status_label.configure(
            text="Band trigger saved — click Refresh Orca Data.",
            text_color=SUCCESS,
        )

    def _toggle_orca_auto_rebalance(self) -> None:
        enabled = bool(self.orca_auto_switch.get())
        self.settings["orca_auto_rebalance_enabled"] = 1 if enabled else 0
        save_settings(self.settings)
        self.orca_auto.refresh_settings(self.settings)
        self._sync_hot_wallet_ui()
        self._schedule_orca_auto_rebalance()
        if enabled and not self.hot_wallet.is_unlocked():
            self.orca_status_label.configure(
                text="Auto-rebalance ON — unlock hot wallet to run overnight.",
                text_color=WARNING,
            )

    def _schedule_orca_auto_rebalance(self) -> None:
        if self._orca_auto_job:
            self.after_cancel(self._orca_auto_job)
            self._orca_auto_job = None
        if not int(self.settings.get("orca_auto_rebalance_enabled", 0)):
            return
        interval_ms = int(self.settings.get("orca_auto_rebalance_seconds", 300)) * 1000
        if interval_ms > 0:
            self._orca_auto_job = self.after(interval_ms, self._orca_auto_tick)

    def _orca_auto_tick(self) -> None:
        self._orca_auto_job = None
        self._schedule_orca_auto_rebalance()
        if self._orca_auto_running or not self.hot_wallet.is_unlocked():
            return
        if not int(self.settings.get("orca_auto_rebalance_enabled", 0)):
            return

        draft = self._orca_runtime_settings()
        self.orca_auto.refresh_settings(draft)
        self._orca_auto_running = True
        self.orca_status_label.configure(text="Auto-rebalance check running...", text_color=WARNING)

        def worker() -> None:
            try:
                result = self.orca_auto.run_cycle(self.hot_wallet.keypair())
                self.after(0, lambda r=result: self._on_orca_auto_complete(r, None))
            except Exception as exc:
                logger.exception("Orca auto-rebalance tick failed")
                self.after(0, lambda e=exc: self._on_orca_auto_complete(None, e))

        threading.Thread(target=worker, daemon=True).start()

    def _on_orca_auto_complete(self, result: AutoRebalanceResult | None, error: Exception | None) -> None:
        self._orca_auto_running = False
        self._sync_hot_wallet_ui()
        if error:
            self.orca_status_label.configure(text=f"Auto error: {error}", text_color=DANGER)
            return
        if result is None:
            return
        if result.action == "idle":
            self.orca_status_label.configure(text=result.message, text_color=MUTED)
            return
        if result.action == "skip":
            self.orca_status_label.configure(text=result.message, text_color=MUTED)
            return
        color = SUCCESS if result.ok else DANGER
        self.orca_status_label.configure(
            text=result.message.split("\n")[0][:120],
            text_color=color,
        )
        if result.ok and result.action in {"create_band", "rebalance", "close"}:
            self._refresh_orca_band()

    def _resolve_orca_wallet(self) -> str:
        hot = self.hot_wallet.get_pubkey().strip()
        if hot:
            return hot
        return self._resolve_wallet_address()

    def _parse_orca_sol_deposit(self) -> float | None:
        raw = self.orca_sol_deposit_entry.get().strip() if hasattr(self, "orca_sol_deposit_entry") else "0"
        try:
            value = float(raw or 0)
        except ValueError:
            return None
        return value if value > 0 else None

    def _resolve_wallet_address(self) -> str:
        wallet = self.wallet_entry.get().strip() if hasattr(self, "wallet_entry") else ""
        if not wallet:
            wallet = str(self.settings.get("wallet", "")).strip()
        return wallet

    def _resolve_main_wallet(self) -> str:
        connected = self.wallet_service.get_pubkey().strip()
        if connected:
            return connected
        return self._resolve_wallet_address()

    def _hot_transfer_asset_name(self) -> str:
        return str(self.hot_transfer_asset.get()).strip().upper() if hasattr(self, "hot_transfer_asset") else "SOL"

    def _hot_transfer_amount_raw(self) -> str:
        return self.hot_transfer_amount_entry.get().strip() if hasattr(self, "hot_transfer_amount_entry") else ""

    def _fill_hot_transfer_max(self, *, direction: str = "withdraw") -> None:
        asset = self._hot_transfer_asset_name()
        draft = self._settings_from_form() if hasattr(self, "setting_entries") else self.settings
        self.wallet_transfer.refresh_settings(draft)
        try:
            if direction == "fund":
                main = self._resolve_main_wallet()
                if not main:
                    raise ValueError("Connect or paste your main wallet address first.")
                balances = self.wallet_transfer.fetch_balances(main)
                amount = resolve_transfer_amount(
                    "max",
                    asset=asset,
                    balance_lamports=balances.sol_lamports,
                    balance_usdc_micro=balances.usdc_micro,
                    direction="fund",
                )
            else:
                hot = self.hot_wallet.get_pubkey().strip()
                if not hot:
                    raise ValueError("Set up a hot wallet first.")
                balances = self.wallet_transfer.fetch_balances(hot)
                amount = resolve_transfer_amount(
                    "max",
                    asset=asset,
                    balance_lamports=balances.sol_lamports,
                    balance_usdc_micro=balances.usdc_micro,
                    direction="withdraw",
                )
        except ValueError as exc:
            messagebox.showerror("Transfer Amount", str(exc))
            return

        self.hot_transfer_amount_entry.delete(0, "end")
        self.hot_transfer_amount_entry.insert(0, format_token_amount(asset, amount))

    def _withdraw_hot_wallet_max(self) -> None:
        self._fill_hot_transfer_max(direction="withdraw")
        self._withdraw_hot_wallet()

    def _resolve_hot_transfer_amount(self, *, direction: str, wallet: str) -> tuple[str, int]:
        asset = self._hot_transfer_asset_name()
        raw = self._hot_transfer_amount_raw()
        balances = self.wallet_transfer.fetch_balances(wallet)
        amount = resolve_transfer_amount(
            raw,
            asset=asset,
            balance_lamports=balances.sol_lamports,
            balance_usdc_micro=balances.usdc_micro,
            direction=direction,
        )
        return asset, amount

    def _fund_hot_wallet(self) -> None:
        hot = self.hot_wallet.get_pubkey().strip()
        if not hot:
            messagebox.showwarning("Fund Hot Wallet", "Generate or import a hot wallet first.")
            return

        main = self._resolve_main_wallet()
        if not main:
            messagebox.showwarning(
                "Fund Hot Wallet",
                "Connect your main wallet in the header (or paste its address), then try again.",
            )
            return
        if main == hot:
            messagebox.showwarning(
                "Fund Hot Wallet",
                "Main wallet and hot wallet are the same address. Use a different main wallet in the header.",
            )
            return
        if not self.wallet_service.is_connected():
            messagebox.showwarning(
                "Fund Hot Wallet",
                "Click Connect in the header so the browser wallet can approve the transfer.",
            )
            return

        draft = self._settings_from_form() if hasattr(self, "setting_entries") else self.settings
        self.wallet_transfer.refresh_settings(draft)
        try:
            asset, amount = self._resolve_hot_transfer_amount(direction="fund", wallet=main)
        except ValueError as exc:
            messagebox.showerror("Fund Hot Wallet", str(exc))
            return

        self.orca_status_label.configure(text="Building fund transfer...", text_color=WARNING)

        def worker() -> None:
            try:
                if asset == "SOL":
                    built = self.wallet_transfer.build_sol_transfer(
                        from_wallet=main,
                        to_wallet=hot,
                        lamports=amount,
                    )
                else:
                    built = self.wallet_transfer.build_usdc_transfer(
                        from_wallet=main,
                        to_wallet=hot,
                        amount_micro=amount,
                    )
                self.after(
                    0,
                    lambda b=built: self._start_sign_request(
                        b,
                        after_swap=False,
                        expected_wallet=main,
                        sign_action="transfer",
                    ),
                )
            except Exception as exc:
                logger.exception("Fund hot wallet failed")
                self.after(0, lambda e=exc: self._on_transfer_flow_error(e, "Fund Hot Wallet"))

        threading.Thread(target=worker, daemon=True).start()

    def _withdraw_hot_wallet(self) -> None:
        hot = self.hot_wallet.get_pubkey().strip()
        if not hot:
            messagebox.showwarning("Withdraw", "Generate or import a hot wallet first.")
            return
        if not self.hot_wallet.is_unlocked():
            messagebox.showwarning("Withdraw", "Unlock the hot wallet first.")
            return

        main = self._resolve_main_wallet()
        if not main:
            messagebox.showwarning(
                "Withdraw",
                "Set your main wallet in the header (Connect or paste address) as the withdrawal destination.",
            )
            return
        if main == hot:
            messagebox.showwarning(
                "Withdraw",
                "Main wallet and hot wallet are the same address. Use a different destination in the header.",
            )
            return

        draft = self._settings_from_form() if hasattr(self, "setting_entries") else self.settings
        self.wallet_transfer.refresh_settings(draft)
        try:
            asset, amount = self._resolve_hot_transfer_amount(direction="withdraw", wallet=hot)
        except ValueError as exc:
            messagebox.showerror("Withdraw", str(exc))
            return

        self.orca_status_label.configure(text="Preparing withdrawal...", text_color=WARNING)

        def worker() -> None:
            try:
                if asset == "SOL":
                    built = self.wallet_transfer.build_sol_transfer(
                        from_wallet=hot,
                        to_wallet=main,
                        lamports=amount,
                    )
                else:
                    built = self.wallet_transfer.build_usdc_transfer(
                        from_wallet=hot,
                        to_wallet=main,
                        amount_micro=amount,
                    )
                keypair = self.hot_wallet.keypair()
                result = self.wallet_transfer.execute_transfer(keypair=keypair, built=built)
                self.after(0, lambda r=result: self._on_withdraw_complete(r, None))
            except Exception as exc:
                logger.exception("Withdraw hot wallet failed")
                self.after(0, lambda e=exc: self._on_withdraw_complete(None, e))

        threading.Thread(target=worker, daemon=True).start()

    def _on_transfer_flow_error(self, exc: Exception, title: str) -> None:
        self.orca_status_label.configure(text=f"Failed: {exc}", text_color=DANGER)
        messagebox.showerror(title, str(exc))

    def _on_withdraw_complete(self, result: Any, error: Exception | None) -> None:
        if error:
            self._on_transfer_flow_error(error, "Withdraw")
            return
        if result is None or not result.ok:
            msg = result.message if result else "Unknown error"
            self.orca_status_label.configure(text=msg, text_color=DANGER)
            messagebox.showerror("Withdraw", msg)
            return
        self.orca_status_label.configure(text=result.message.split("\n")[0], text_color=SUCCESS)
        messagebox.showinfo("Withdraw Sent", result.message)
        self._refresh_orca_band()

    def _cancel_orca_refresh_timeout(self) -> None:
        if self._orca_refresh_timeout_job:
            self.after_cancel(self._orca_refresh_timeout_job)
            self._orca_refresh_timeout_job = None

    def _orca_refresh_timed_out(self) -> None:
        self._orca_refresh_timeout_job = None
        if not self._orca_refreshing:
            return
        self._orca_refreshing = False
        self.orca_status_label.configure(
            text="Orca refresh timed out — check RPC URL / VPN, then retry.",
            text_color=DANGER,
        )
        if hasattr(self, "orca_create_button"):
            self.orca_create_button.configure(state="normal")

    def _refresh_orca_band(self) -> None:
        if self._orca_refreshing:
            return
        wallet = self._resolve_orca_wallet()
        if not wallet:
            messagebox.showwarning(
                "Hot Wallet Required",
                "Generate or import a hot wallet on the Orca tab, then fund it.",
            )
            return

        self._orca_refreshing = True
        self._cancel_orca_refresh_timeout()
        self._orca_refresh_timeout_job = self.after(120_000, self._orca_refresh_timed_out)
        self.orca_status_label.configure(text="Loading Orca pool + wallet...", text_color=WARNING)
        if hasattr(self, "orca_create_button"):
            self.orca_create_button.configure(state="disabled")
        sol_deposit = self._parse_orca_sol_deposit()
        draft = self._orca_runtime_settings()
        self.orca_service.refresh_settings(draft)

        def worker() -> None:
            try:
                snapshot = self.orca_service.fetch_snapshot(wallet, sol_deposit=sol_deposit)
                self.after(0, lambda s=snapshot: self._show_orca_snapshot(s, None))
            except Exception as exc:
                logger.exception("Orca refresh failed")
                self.after(0, lambda e=exc: self._show_orca_snapshot(None, e))

        threading.Thread(target=worker, daemon=True).start()

    def _show_orca_snapshot(self, snapshot: OrcaBandSnapshot | None, error: Exception | None) -> None:
        self._orca_refreshing = False
        self._cancel_orca_refresh_timeout()
        if hasattr(self, "orca_create_button"):
            self.orca_create_button.configure(state="normal")
        if error or snapshot is None:
            self.orca_status_label.configure(text=f"Error: {error}", text_color=DANGER)
            if error:
                self._render_hot_positions_panel(self._hot_positions_cache)
            return

        self._orca_snapshot = snapshot
        self._last_sol_price_usd = float(snapshot.current_price or 0)
        hot_lp_usd = sum(float(pos.liquidity_usd or 0) for pos in snapshot.positions)
        self._refresh_capital_async(hot_lp_usd=hot_lp_usd, sol_price_usd=self._last_sol_price_usd)
        pos_count = len(snapshot.positions)
        self.orca_status_label.configure(
            text=f"Updated {snapshot.fetched_at} — {pos_count} Orca position(s)",
            text_color=SUCCESS if not snapshot.errors else WARNING,
        )
        self.orca_summary_label.configure(
            text=(
                f"Pool TVL ${snapshot.tvl_usd:,.0f} | Price ${snapshot.current_price:.2f} | "
                f"Wallet {snapshot.wallet_sol:.4f} SOL + {snapshot.wallet_usdc:.2f} USDC"
            ),
        )

        lines = [
            f"Pool: {snapshot.pool_label} ({snapshot.pool_address[:8]}…)",
            f"Tick spacing: {snapshot.tick_spacing}",
            "",
        ]
        if snapshot.recommended_range:
            band = snapshot.recommended_range
            lines.extend(
                [
                    "── Recommended band (from your band width %) ──",
                    f"Range: ${band.lower_price:.2f} – ${band.upper_price:.2f}  (width {band.band_width_pct:.1f}%)",
                    f"Ticks: {band.tick_lower} to {band.tick_upper}",
                    band.rationale,
                    "",
                ]
            )
        if snapshot.deposit_plan:
            plan = snapshot.deposit_plan
            total_usd = snapshot.wallet_sol * snapshot.current_price + snapshot.wallet_usdc
            target_half = total_usd / 2 if total_usd > 0 else 0
            fee_reserve_sol = 0.05
            lines.extend(
                [
                    "── Balanced POC (~50/50 SOL + USDC, 95% deposit buffer) ──",
                    f"Wallet total ~${total_usd:,.2f} → target ~${target_half:,.2f} SOL + ~${target_half:,.2f} USDC in band",
                    (
                        f"Step 1: Swap ~{plan.swap_sol_amount:.4f} SOL → USDC via Jupiter "
                        f"(you have {snapshot.wallet_usdc:.2f} USDC; need ~{plan.usdc_amount:.2f} for centered range)"
                        if plan.needs_swap
                        else f"Wallet already balanced enough ({snapshot.wallet_usdc:.2f} USDC on hand)"
                    ),
                    (
                        f"Step 2: Deposit ~{plan.sol_amount:.4f} SOL + ~{plan.usdc_amount:.2f} USDC into Orca band"
                    ),
                    f"Keeps ~{fee_reserve_sol:.2f} SOL for fees; SKR stake untouched.",
                    "",
                    "── Deposit plan ──",
                    plan.note,
                    "",
                ]
            )
        if snapshot.positions:
            lines.append("── Existing Orca positions (all pools) ──")
            for pos in snapshot.positions:
                status = "IN RANGE" if pos.in_range else "OUT OF RANGE"
                pool = pos.pool_label or snapshot.pool_label
                short_addr = f"{pos.address[:8]}…" if pos.address else "—"
                lines.append(
                    f"{status}  {pool}  ${pos.lower_price:.2f}–${pos.upper_price:.2f}  "
                    f"edge {pos.edge_pct:.1f}%  ~${pos.liquidity_usd:,.2f}  ({short_addr})"
                )
            lines.append("")
        else:
            lines.append("No Orca CLMM positions yet for this wallet.")
            lines.append("")

        if snapshot.errors:
            lines.append("── Warnings ──")
            lines.extend(snapshot.errors)

        self.orca_detail.configure(state="normal")
        self.orca_detail.delete("1.0", "end")
        self.orca_detail.insert("1.0", "\n".join(lines))
        self.orca_detail.configure(state="disabled")
        self._update_orca_position_menu(snapshot)
        rows = self._orca_positions_as_rows(snapshot)
        self._hot_positions_cache = rows
        self._render_hot_positions_panel(rows)

    @staticmethod
    def _orca_position_label(pos: OrcaPositionView) -> str:
        status = "IN" if pos.in_range else "OOB"
        short_addr = f"{pos.address[:8]}…" if pos.address else "—"
        pool = pos.pool_label or "band"
        return (
            f"[{status}] {pool}  ${pos.lower_price:.0f}–${pos.upper_price:.0f}  "
            f"${pos.liquidity_usd:,.0f}  ({short_addr})"
        )

    def _update_orca_position_menu(self, snapshot: OrcaBandSnapshot | None) -> None:
        if not hasattr(self, "orca_position_menu"):
            return
        self._orca_position_lookup = {}
        if not snapshot or not snapshot.positions:
            self.orca_position_menu.configure(values=["No positions — refresh Orca data"])
            self.orca_position_menu.set("No positions — refresh Orca data")
            self.orca_close_button.configure(state="disabled")
            self.orca_rebalance_selected_button.configure(state="disabled")
            return

        labels: list[str] = []
        default_label = ""
        for pos in snapshot.positions:
            label = self._orca_position_label(pos)
            if pos.address:
                self._orca_position_lookup[label] = pos
            labels.append(label)
            if not default_label and not pos.in_range:
                default_label = label
        if not default_label:
            default_label = labels[0]

        self.orca_position_menu.configure(values=labels)
        self.orca_position_menu.set(default_label)
        unlocked = self.hot_wallet.is_unlocked()
        self.orca_close_button.configure(state="normal" if unlocked else "disabled")
        self.orca_rebalance_selected_button.configure(state="normal" if unlocked else "disabled")

    def _selected_orca_position(self) -> OrcaPositionView | None:
        if not hasattr(self, "orca_position_menu"):
            return None
        label = self.orca_position_menu.get().strip()
        return self._orca_position_lookup.get(label)

    @staticmethod
    def _position_view_from_row(row: dict[str, Any], *, default_pool: str = "") -> OrcaPositionView | None:
        address = str(row.get("address", "")).strip()
        pool_address = str(row.get("pool_address", "") or default_pool).strip()
        if not address:
            return None
        return OrcaPositionView(
            address=address,
            pool_address=pool_address,
            lower_price=float(row.get("lower_price", 0) or 0),
            upper_price=float(row.get("upper_price", 0) or 0),
            current_price=0.0,
            in_range=bool(row.get("in_range")),
            edge_pct=float(row.get("edge_pct", 0) or 0),
            liquidity_usd=float(row.get("value_usd", 0) or 0),
            fees_usd=float(row.get("fees_usd", 0) or 0),
            mint_a=SOL_MINT,
            mint_b=USDC_MINT,
            pool_label=str(row.get("pair", "SOL/USDC")),
        )

    def _selected_band_row(self) -> dict[str, Any] | None:
        selected = self.positions_tree.selection()
        if not selected or not self.portfolio:
            return None
        address = selected[0]
        return next(
            (p for p in self.portfolio.orca_positions if str(p.get("address", "")) == address),
            None,
        )

    def _close_selected_band_from_table(self, *, reopen: bool) -> None:
        row = self._selected_band_row()
        if not row:
            messagebox.showinfo("Select Band", "Select a row in the table first.")
            return
        default_pool = str(self.settings.get("orca_sol_usdc_pool", "")).strip()
        position = self._position_view_from_row(row, default_pool=default_pool)
        if not position:
            messagebox.showwarning("Band", "Could not resolve position details.")
            return
        self._execute_close_position(position, reopen=reopen)

    def _close_selected_orca_position(self, *, reopen: bool) -> None:
        position = self._selected_orca_position()
        if not position:
            messagebox.showinfo("Select Position", "Refresh Orca data and pick a band from the dropdown.")
            return
        self._execute_close_position(position, reopen=reopen)

    def _execute_close_position(self, position: OrcaPositionView, *, reopen: bool) -> None:
        if not self.hot_wallet.is_unlocked():
            messagebox.showwarning(
                "Unlock Hot Wallet",
                "Unlock the hot wallet to close or rebalance bands locally.",
            )
            return

        pool = position.pool_label or "band"
        action = "Close & reopen" if reopen else "Close"
        status = "OUT OF RANGE" if not position.in_range else "in range"
        if not messagebox.askyesno(
            action,
            f"{action} {pool} position?\n\n"
            f"Status: {status}\n"
            f"Range: ${position.lower_price:.2f}–${position.upper_price:.2f}\n"
            f"Value: ~${position.liquidity_usd:,.2f}\n"
            f"Address: {position.address}",
        ):
            return

        draft = self._orca_runtime_settings()
        self.orca_auto.refresh_settings(draft)
        if hasattr(self, "orca_close_button"):
            self.orca_close_button.configure(state="disabled")
            self.orca_rebalance_selected_button.configure(state="disabled")
        if hasattr(self, "bands_close_button"):
            self.bands_close_button.configure(state="disabled")
            self.bands_reopen_button.configure(state="disabled")
        self.orca_status_label.configure(
            text=f"{'Rebalancing' if reopen else 'Closing'} {pool}…",
            text_color=WARNING,
        )
        keypair = self.hot_wallet.keypair()

        def worker() -> None:
            try:
                result = self.orca_auto.close_position(keypair, position, reopen=reopen)
                self.after(0, lambda: self._on_manual_close_complete(result, None))
            except Exception as exc:
                logger.exception("Manual Orca close failed")
                self.after(0, lambda: self._on_manual_close_complete(None, exc))

        threading.Thread(target=worker, daemon=True).start()

    def _on_manual_close_complete(self, result: AutoRebalanceResult | None, error: Exception | None) -> None:
        self._update_orca_position_menu(self._orca_snapshot)
        self._sync_band_action_buttons()
        if error:
            self.orca_status_label.configure(text=f"Failed: {error}", text_color=DANGER)
            messagebox.showerror("Orca Band", str(error))
            return
        if result is None or not result.ok:
            msg = result.message if result else "Unknown error"
            self.orca_status_label.configure(text=msg, text_color=DANGER)
            messagebox.showerror("Orca Band", msg)
            return
        self.orca_status_label.configure(text=result.message.split("\n")[0], text_color=SUCCESS)
        messagebox.showinfo("Transaction Sent", result.message)
        self._refresh_orca_band()

    def _create_orca_band(self) -> None:
        wallet = self._resolve_orca_wallet()
        if not wallet:
            messagebox.showwarning("Hot Wallet", "Set up and fund a hot wallet on the Orca tab.")
            return

        if self.hot_wallet.is_unlocked():
            self._create_orca_band_local(wallet)
            return

        if not self.wallet_service.is_connected():
            messagebox.showwarning(
                "Unlock Hot Wallet",
                "Unlock the hot wallet for local signing, or Connect Jupiter in the header for browser signing.",
            )
            return

        if not self._orca_snapshot or not self._orca_snapshot.recommended_range:
            messagebox.showinfo("Refresh First", "Click Refresh Orca Data to compute the optimal range.")
            return

        plan = self._orca_snapshot.deposit_plan
        band = self._orca_snapshot.recommended_range
        if not plan:
            messagebox.showwarning("No Deposit Plan", "Could not build a deposit plan. Check warnings on the tab.")
            return

        if plan.needs_swap:
            if not messagebox.askyesno(
                "Swap Required",
                f"Your wallet needs more USDC.\n\n{plan.note}\n\n"
                "Proceed with a Jupiter swap first, then open the Orca band?",
            ):
                return

        draft = self._orca_runtime_settings()
        self.orca_opener.refresh_settings(draft)
        self.orca_create_button.configure(state="disabled")
        self.orca_status_label.configure(text="Building transaction...", text_color=WARNING)

        def worker() -> None:
            try:
                if plan.needs_swap:
                    swap_lamports = int(plan.swap_sol_amount * 1_000_000_000)
                    swap_tx = self.orca_opener.build_jupiter_swap_tx(
                        wallet=wallet,
                        input_mint=SOL_MINT,
                        output_mint=USDC_MINT,
                        amount_lamports=max(swap_lamports, 10_000_000),
                    )
                    self.after(0, lambda: self._start_sign_request(swap_tx, after_swap=True))
                    return

                open_tx = self.orca_opener.build_open_position_tx(
                    wallet=wallet,
                    pool_address=self._orca_snapshot.pool_address,
                    band_range=band,
                    sol_lamports=plan.sol_lamports,
                    liquidity=plan.liquidity,
                    token_max_a=0,
                    token_max_b=0,
                )
                self.after(0, lambda: self._start_sign_request(open_tx, after_swap=False))
            except Exception as exc:
                logger.exception("Create Orca band failed")
                self.after(0, lambda: self._on_sign_flow_error(exc))

        threading.Thread(target=worker, daemon=True).start()

    def _create_orca_band_local(self, wallet: str) -> None:
        if not self._orca_snapshot or not self._orca_snapshot.recommended_range:
            messagebox.showinfo("Refresh First", "Click Refresh Orca Data to compute the optimal range.")
            return

        plan = self._orca_snapshot.deposit_plan
        band = self._orca_snapshot.recommended_range
        if not plan:
            messagebox.showwarning("No Deposit Plan", "Could not build a deposit plan. Check warnings on the tab.")
            return

        if plan.needs_swap:
            if not messagebox.askyesno(
                "Swap Required",
                f"Hot wallet needs more USDC.\n\n{plan.note}\n\nProceed with local-signed swap + open band?",
            ):
                return

        draft = self._orca_runtime_settings()
        self.orca_opener.refresh_settings(draft)
        self.orca_create_button.configure(state="disabled")
        self.orca_status_label.configure(text="Signing locally with hot wallet...", text_color=WARNING)
        keypair = self.hot_wallet.keypair()

        def worker() -> None:
            try:
                result = self.orca_auto._create_band(keypair, wallet, self._orca_snapshot)
                self.after(0, lambda: self._on_local_band_complete(result, None))
            except Exception as exc:
                logger.exception("Local create band failed")
                self.after(0, lambda: self._on_local_band_complete(None, exc))

        threading.Thread(target=worker, daemon=True).start()

    def _on_local_band_complete(self, result: AutoRebalanceResult | None, error: Exception | None) -> None:
        self.orca_create_button.configure(state="normal")
        if error:
            self.orca_status_label.configure(text=f"Failed: {error}", text_color=DANGER)
            messagebox.showerror("Orca Band", str(error))
            return
        if result is None or not result.ok:
            msg = result.message if result else "Unknown error"
            self.orca_status_label.configure(text=msg, text_color=DANGER)
            messagebox.showerror("Orca Band", msg)
            return
        self.orca_status_label.configure(text=result.message.split("\n")[0], text_color=SUCCESS)
        messagebox.showinfo("Transaction Sent", result.message)
        self._refresh_orca_band()

    def _start_sign_request(
        self,
        built_tx: Any,
        *,
        after_swap: bool = False,
        expected_wallet: str = "",
        sign_action: str = "refresh_orca",
    ) -> None:
        self._after_swap_open = after_swap
        self._sign_action = sign_action
        wallet = expected_wallet.strip() or self.wallet_entry.get().strip()
        started, message, request_id = self.wallet_service.start_sign_flow(
            unsigned_tx_base64=built_tx.unsigned_tx_base64,
            summary=built_tx.summary,
            position_mint_secret=built_tx.position_mint_secret,
            blockhash=built_tx.blockhash,
            expected_wallet=wallet,
        )
        self.orca_create_button.configure(state="normal")
        if not started:
            self.orca_status_label.configure(text=message, text_color=DANGER)
            messagebox.showwarning("Sign Failed", message)
            return

        self._sign_request_id = request_id
        self._sign_poll_deadline = datetime.now(timezone.utc) + timedelta(
            milliseconds=SIGN_TIMEOUT_MS
        )
        if sign_action == "transfer":
            label = "transfer"
        else:
            label = "swap" if after_swap else "open band"
        port = self.wallet_service.get_server_port()
        port_hint = f" (port {port})" if port else ""
        self.orca_status_label.configure(
            text=f"Browser opened{port_hint} — approve {label} in wallet. Use only this tab.",
            text_color=WARNING,
        )
        self._schedule_sign_poll()

    def _on_sign_flow_error(self, exc: Exception) -> None:
        self.orca_create_button.configure(state="normal")
        self.orca_status_label.configure(text=f"Failed: {exc}", text_color=DANGER)
        messagebox.showerror("Orca Band", str(exc))

    def _schedule_sign_poll(self) -> None:
        if self._sign_poll_job:
            self.after_cancel(self._sign_poll_job)
        self._sign_poll_job = self.after(1000, self._sign_poll_tick)

    def _sign_poll_tick(self) -> None:
        if not self._sign_request_id:
            return

        result = self.wallet_service.get_sign_result(self._sign_request_id)
        if result:
            self._sign_poll_job = None
            self._broadcast_signed_tx(result)
            return

        if self._sign_poll_deadline and datetime.now(timezone.utc) < self._sign_poll_deadline:
            self._schedule_sign_poll()
            return

        self._sign_poll_job = None
        self.wallet_service.stop_server()
        self.orca_status_label.configure(text="Sign timed out — try again.", text_color=DANGER)

    def _cancel_broadcast_timeout(self) -> None:
        if self._broadcast_timeout_job:
            self.after_cancel(self._broadcast_timeout_job)
            self._broadcast_timeout_job = None
        if self._broadcast_hard_timeout_job:
            self.after_cancel(self._broadcast_hard_timeout_job)
            self._broadcast_hard_timeout_job = None

    def _broadcast_slow_warning(self) -> None:
        self._broadcast_timeout_job = None
        self.orca_status_label.configure(
            text="Still broadcasting — should finish in a few seconds. Please wait...",
            text_color=WARNING,
        )

    def _broadcast_timed_out(self) -> None:
        self._broadcast_timeout_job = None
        if self._broadcast_finished:
            return
        self._broadcast_finished = True
        self._on_broadcast_complete(
            None,
            TimeoutError(
                "Broadcast timed out. The swap was NOT sent — your SOL balance is unchanged.\n\n"
                "Close the dashboard, reopen the latest CLMM-Dashboard.exe, then click "
                "Create Orca Band again."
            ),
        )

    def _broadcast_signed_tx(self, result: dict[str, Any]) -> None:
        self._cancel_broadcast_timeout()
        self._broadcast_finished = False
        self.orca_status_label.configure(text="Broadcasting transaction...", text_color=WARNING)
        self._broadcast_timeout_job = self.after(15_000, self._broadcast_slow_warning)
        self._broadcast_hard_timeout_job = self.after(90_000, self._broadcast_timed_out)
        draft = self._settings_from_form() if hasattr(self, "setting_entries") else self.settings
        self.orca_opener.refresh_settings(draft)

        def worker() -> None:
            try:
                broadcast = self.orca_opener.finalize_and_broadcast(
                    signed_tx_base64=str(result.get("signed_tx_base64", "")),
                    position_mint_secret=list(result.get("position_mint_secret") or []),
                    blockhash=str(result.get("blockhash", "")),
                )
                self.after(0, lambda: self._on_broadcast_complete(broadcast, None))
            except Exception as exc:
                self.after(0, lambda: self._on_broadcast_complete(None, exc))

        threading.Thread(target=worker, daemon=True).start()

    def _on_broadcast_complete(self, broadcast: Any, error: Exception | None) -> None:
        if self._broadcast_finished and error is None:
            return
        self._broadcast_finished = True
        self._cancel_broadcast_timeout()
        self.wallet_service.schedule_stop_server(delay_seconds=120.0)
        self.wallet_service.clear_sign_state()
        self._sign_request_id = ""

        if error or broadcast is None or not broadcast.ok:
            hint = ""
            err_text = str(error or "Unknown RPC error")
            if "blockhash" in err_text.lower() or "expired" in err_text.lower():
                hint = "\n\nTransaction expired — click Create Orca Band again for a fresh quote."
            elif "timeout" in err_text.lower() or "timed out" in err_text.lower():
                hint = "\n\nYour SOL was not spent. Safe to retry Create Orca Band."
            elif "could not broadcast" in err_text.lower():
                hint = "\n\nYour SOL was not spent. Safe to retry Create Orca Band."
            self.orca_status_label.configure(
                text="Swap not sent — safe to retry Create Orca Band.",
                text_color=DANGER,
            )
            messagebox.showerror("Transaction Failed", err_text + hint)
            return

        self.orca_status_label.configure(text=broadcast.message, text_color=SUCCESS)
        messagebox.showinfo("Transaction Sent", broadcast.message)

        sign_action = getattr(self, "_sign_action", "refresh_orca")
        self._sign_action = "refresh_orca"

        if getattr(self, "_after_swap_open", False):
            self._after_swap_open = False
            self.orca_status_label.configure(text="Swap sent — refreshing balances...", text_color=WARNING)

            def refresh_then_open() -> None:
                import time

                time.sleep(8)
                wallet = self._resolve_orca_wallet()
                sol_deposit = self._parse_orca_sol_deposit()
                snapshot = self.orca_service.fetch_snapshot(wallet, sol_deposit=sol_deposit)
                self.after(0, lambda: self._show_orca_snapshot(snapshot, None))
                self.after(0, self._create_orca_band)

            threading.Thread(target=refresh_then_open, daemon=True).start()
        elif sign_action == "transfer":
            self.orca_status_label.configure(text="Transfer sent — refreshing hot wallet balance...", text_color=SUCCESS)
            self._refresh_orca_band()
        else:
            self._refresh_orca_band()


def run_app() -> None:
    app = CLMMDashboardApp()
    app.mainloop()