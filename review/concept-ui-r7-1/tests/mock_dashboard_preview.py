"""Mock-only dashboard presentation check. No real app startup or wallet access.

Run .venv/bin/python -B tests/mock_dashboard_preview.py --check for an offline
withdrawn-window test, or omit --check to open an inert example preview.
"""
from __future__ import annotations

import argparse
import copy
import sys
import time
import tkinter as tk
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import customtkinter as ctk
from src.config_store import DEFAULT_SETTINGS
from src.models import PortfolioSummary, SwapComparisonResult, SwapVenueQuote
from types import SimpleNamespace
from src.services.wallet_capital_service import CapitalOverview, WalletCapitalRow
from src.ui import app as ui


class FakeWallet:
    configured = True

    def has_wallet(self):
        return self.configured

    def is_unlocked(self):
        return False

    def get_pubkey(self):
        return "MOCK-ADDRESS-NOT-A-WALLET" if self.configured else ""


class Preview(ui.CLMMDashboardApp):
    """Run the actual UI builder, never CLMMDashboardApp.__init__."""

    def __init__(self, *, check: bool):
        super(ui.CLMMDashboardApp, self).__init__()
        self.withdraw()
        self.settings = copy.deepcopy(DEFAULT_SETTINGS)
        self.title("CLMM / Liquidity — OFFLINE MOCK")
        tk.Wm.wm_geometry(self, "1024x620")
        tk.Wm.wm_minsize(self, 900, 580)
        self.hot_wallet = FakeWallet()
        self._hot_positions_cache = []
        self.portfolio = None
        self._build_header()
        with patch.object(ui, "load_rotation_state", return_value={}), patch.object(
            ui, "rebalance_cost_summary",
            return_value={"count": 3, "total_cost_usd": 0.88, "total_fees_usd": 6.45,
                          "net_usd": 5.57, "recent": []}
        ), patch.object(self, "_sync_hot_wallet_ui", return_value=None):
            self._build_tabs()
        # Disable every actionable control before allowing the window to map.
        self._disable_actions(self)
        self.status_label.configure(text="OFFLINE MOCK — synthetic fixtures only | All actions disabled")
        self.wallet_entry.configure(state="disabled")
        self.portfolio = PortfolioSummary(
            wallet="MOCK", total_value_usd=3840.5, total_fees_usd=18.36, average_apr_24h=65.4,
            average_apr=31.2, in_range_pct=66.7, orca_positions=[
                dict(address="MOCK-A",pair="SOL/USDC",value_usd=1500.0,lower_price=57.65,
                     upper_price=58.10,current_price=58.13,in_range=False,fees_usd=7.25,edge_pct=0.05,apr_24h=82.3,apr_7d=40.2),
                dict(address="MOCK-B",pair="SOL/USDC",value_usd=1420.5,lower_price=57.00,
                     upper_price=58.50,current_price=58.13,in_range=True,fees_usd=8.20,edge_pct=0.64,apr_24h=70.0,apr_7d=30.1),
                dict(address="MOCK-C",pair="SOL/USDC",value_usd=920.0,lower_price=56.50,
                     upper_price=59.50,current_price=58.13,in_range=True,fees_usd=2.91,edge_pct=1.84,apr_24h=44.0,apr_7d=23.5),
            ], fetched_at="MOCK fixture time", errors=[],
        )
        capital = CapitalOverview(main=WalletCapitalRow("MOCK","main","Mock main",sol=0.52,usdc=115,
                       skr_liquid=450,skr_staked=35000,sol_price_usd=58.13,skr_price_usd=.008),
            hot=WalletCapitalRow("MOCK","hot","Mock hot",sol=.24,usdc=32,lp_deployed_usd=3840.50,
                                 sol_price_usd=58.13,skr_price_usd=.008))
        self._render_capital_panel(capital)
        self._update_overview(self.portfolio)
        self._update_metrics_tab(self.portfolio)
        self._set_overview_activity("pool", "$58.13 | TVL $1.24M", "Tick spacing 64 | Synthetic fixture")
        quote = SwapVenueQuote(provider="MOCK", venue="Mock venue", input_mint="MOCK", output_mint="MOCK",
            in_amount=1000000000, out_amount=58100000, out_amount_guaranteed=58000000,
            out_display="58.10", in_usd_value=58.13, out_usd_value=58.10, price_impact_pct=.05,
            fee_bps=4.0, route_detail="Synthetic comparison", is_best=True)
        self._show_swap_comparison(SwapComparisonResult("SOL","USDC",1.0,50,
            quotes=[quote],best_venue="Mock venue",recommendation="Mock example"), None)
        self._show_advisor_report(SimpleNamespace(summary="Synthetic report", skr_rotation="", clmm_guidance="",
            swap_guidance="", action_items=[], llm_narrative="", risks="", used_llm=False, generated_at="MOCK"), None)
        self._disable_actions(self)
        self._motion_button.configure(state="normal")
        self._positions_nav.configure(state="normal")
        self._overview_nav.configure(state="normal")
        self.update_idletasks()
        self._layout_matrix()
        if not check:self.deiconify()

    def _disable_actions(self, widget):
        for child in widget.winfo_children():
            if isinstance(child, (ctk.CTkButton,ctk.CTkSwitch,ctk.CTkEntry,ctk.CTkOptionMenu,
                                  ctk.CTkComboBox,ctk.CTkCheckBox,ctk.CTkRadioButton)):
                child.configure(state="disabled")
            self._disable_actions(child)

    def _on_position_selected(self, _event=None):
        # Never invoke app selection logic from demo.
        return None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--motion", action="store_true")
    parser.add_argument("--size", default="1024x620", choices=["1220x760","1024x664","1024x620","1024x600","1024x580"])
    args = parser.parse_args()
    ctk.set_appearance_mode("dark")
    ctk.set_default_color_theme("blue")
    preview = Preview(check=True)
    if args.check:
        try:
            assert preview._motion_id is None
            preview._set_motion(True);token=preview._motion_id
            until=time.monotonic()+1.5
            while preview._phase==0 and time.monotonic()<until:preview.update();time.sleep(.02)
            assert preview._phase and preview._motion_id!=token
            preview._set_motion(False);assert preview._motion_id is None
            l,r=preview._gutters
            assert l.winfo_x()+l.winfo_width()<=preview.tabs.winfo_x()
            assert r.winfo_x()>=preview.tabs.winfo_x()+preview.tabs.winfo_width()
            header=preview.wallet_entry.master.master
            if preview._header_motion.winfo_manager():assert preview._header_motion.winfo_x()>=header.winfo_children()[0].winfo_width()
            if preview._header_motion.winfo_manager():assert preview._header_motion.winfo_x()+preview._header_motion.winfo_width()<=preview.wallet_entry.master.winfo_x()
            assert preview._overview_matrix_band.winfo_manager()=="pack"
            assert len(preview._overview_matrix_band.find_all())>0
            assert preview._motion_button.winfo_manager()=="pack"
            print("PASS: candidate app header + full-width overview texture + perimeter motion; static default, stop, no panel overlap.")
            assert preview.card_labels["total_value"].cget("text") == "$3,840.50"
            assert preview.card_labels["positions_count"].cget("text") == "3 rpt."
            assert preview.card_labels["in_range"].cget("text")=="60.94%"
            assert preview.capital_graph_state==(2340.5,1500.0,0.0)
            preview._positions_nav.invoke();assert preview.tabs.get()=="Bands"
            preview._update_positions_table(preview.portfolio)
            preview.positions_tree.selection_set("MOCK-A")
            ui.CLMMDashboardApp._on_position_selected(preview)
            for _ in range(5):preview.update();time.sleep(.025)
            preview._render_detail_plot()
            assert preview._detail_plot_state[0] is True
            assert preview.position_detail_plot.find_withtag("marker")
            assert preview.bands_close_button.cget("state")=="disabled"
            preview._detail_plot_state=None;preview._render_detail_plot()
            assert not preview.position_detail_plot.find_withtag("marker")
            preview._overview_nav.invoke();assert preview.tabs.get()=="Overview"
            assert preview.hot_positions_out_label.cget("text") == "1 REPORTED OUT"
            assert len(preview.hot_positions_cards.winfo_children()) == 3
            assert preview.overview_cost_label.cget("text").startswith("Ledger (reported; costs may be estimates): 3 rebalances")
            assert preview._capital_metric_labels["hot_lp"].cget("text") == "$3,840.50"
            assert all(name in preview.tabs._tab_dict for name in (
                "Overview","Orca LP","Bands","Metrics & Fees","AI Advisor","Settings"))
            assert "Mock venue" in preview.overview_activity_labels["swap"].cget("text")
            assert "Not tracked" in preview.overview_activity_labels["range_time"].cget("text")
            assert "Reported snapshot" in preview.overview_activity_labels["freshness"].cget("text")
            assert "SKR Strategy" not in preview.tabs._tab_dict
            assert "Model: Unavailable" in preview.overview_activity_labels["metrics"].cget("text")
            assert "Rules ready" in preview.overview_activity_labels["advisor"].cget("text")
            assert "TVL" in preview.overview_activity_labels["pool"].cget("text")
            assert "elapsed" in preview.overview_activity_details["range_time"].cget("text")
            assert "quotes" in preview.overview_activity_details["swap"].cget("text")
            assert "Owner coverage" in preview.overview_activity_details["metrics"].cget("text")
            print("PASS: KPI, 3 bands, capital, ledger, six tabs and all six activity summaries and details.")
            print("Native typography: key numeric label",preview.card_labels["total_value"].cget("font").cget("size"),
                  "body",preview.overview_activity_labels["pool"].cget("font").cget("size"),
                  "Tk scaling",preview.tk.call("tk","scaling"))
            positions = copy.deepcopy(preview.portfolio.orca_positions)
            trial=copy.deepcopy(preview.portfolio);trial.in_range_pct=99;trial.positions=[object()]
            preview._update_overview(trial)
            assert preview.card_labels["in_range"].cget("text")=="60.94%"
            trial.orca_positions[0]["in_range"]=True
            preview._update_overview(trial);assert preview.card_labels["in_range"].cget("text")=="—";assert preview.capital_graph_state==(2340.5,0.,1500.)
            trial.orca_positions=copy.deepcopy(positions)
            for rr in trial.orca_positions:
                rr["current_price"]=rr["upper_price"]+1;rr["in_range"]=False
            preview._update_overview(trial);assert preview.card_labels["in_range"].cget("text")=="0.00%";assert preview.capital_graph_state==(0.,3840.5,0.)
            trial.orca_positions[0]["value_usd"]=None
            preview._update_overview(trial);assert preview.capital_graph_state is None
            preview._update_overview(preview.portfolio)
            print("PASS: capital composition mirrors denominator; unknown bucket retains reported values; missing value no chart")
            print("PASS: capital weighting from returned Orca rows only, aggregate ignored, conflict unknown, all outside zero; no elapsed claim.")
            for viewport in ("1220x760","1024x664","1024x620","1024x600","1024x580"):
                tk.Wm.wm_geometry(preview, viewport)
                preview.tabs.set("Overview")
                for _ in range(5):
                    preview.update()
                    time.sleep(.025)
                assert preview.winfo_width() == int(viewport.split("x")[0]), (viewport, preview.winfo_width())
                assert preview.winfo_height() == int(viewport.split("x")[1]), (viewport, preview.winfo_height())
                assert preview._motion_button.winfo_manager()=="pack"
                if preview._header_motion.winfo_manager():assert preview._header_motion.winfo_x()+preview._header_motion.winfo_width()<=preview.wallet_entry.master.winfo_x()
                if preview._header_motion.winfo_manager():assert preview._header_motion.winfo_x()>=header.winfo_children()[0].winfo_width()
                for count in (0, 1, 3, 4):
                    rows = (positions + [{**positions[0],"address":"MOCK-D"}])[:count]
                    preview._render_hot_positions_panel(rows)
                    for _ in range(4):
                        preview.update()
                        time.sleep(.025)
                    canvas = preview.overview_tab._parent_canvas
                    content = preview.hot_positions_cards
                    assert preview.overview_tab.winfo_width() == canvas.winfo_width(), (viewport, count, "stale native canvas width")
                    assert content.winfo_width() >= content.winfo_reqwidth(), (viewport, count, "horizontal overflow")
                    assert preview.capital_panel.winfo_width() >= preview.capital_panel.winfo_reqwidth()
                    assert preview._overview_lower.winfo_width()>=preview._overview_lower.winfo_reqwidth()
                    if count<=3 and viewport in ("1024x664",):
                        assert preview._overview_lower.winfo_y()+preview._overview_lower.winfo_height()<=canvas.winfo_height()
                    assert preview.overview_cost_label.winfo_height() >= preview.overview_cost_label.winfo_reqheight()
                    assert preview.overview_errors.winfo_height() >= preview.overview_errors.winfo_reqheight()
                    visible_end = preview._overview_middle.winfo_y()+preview.hot_positions_panel.winfo_y()+preview.hot_positions_panel.winfo_height()
                    if count:
                        assert preview.capital_graph_state is not None
                        assert preview.capital_graph.find_withtag("mix-legend")
                        legend=preview.capital_graph.bbox("mix-legend")
                        assert legend and legend[2]<=preview.capital_graph.winfo_width(),(viewport,legend,preview.capital_graph.winfo_width())
                        cards=preview.hot_positions_cards.winfo_children()
                        plots=[w for cell in cards for card in cell.winfo_children() for w in card.winfo_children() if isinstance(w,tk.Canvas)]
                        assert len(plots)==count
                        assert all(plot.find_withtag("marker") for plot in plots)
                    else:assert preview.capital_graph_state is None
                    if count <= 3:
                        assert canvas.winfo_height() >= visible_end, (viewport, count, "bands clipped")
                        assert preview._overview_middle.winfo_y()+preview.automation_overview.master.winfo_y()+preview.automation_overview.winfo_y()+preview.automation_overview.winfo_height()<=canvas.winfo_height(),(viewport,count,"safety clipped")
                        assert preview._overview_bottom.winfo_y()+preview.overview_cost_label.master.winfo_y()+preview.overview_cost_label.winfo_y()+preview.overview_cost_label.winfo_height()<=canvas.winfo_height(),(viewport,count,"ledger clipped")
                    full_height = canvas.bbox("all")[3]
                    if count <= 3 and viewport in ("1220x760","1024x664"):
                        assert full_height <= canvas.winfo_height(), (viewport, count, "unexpected overall scrolling")
                    print(f"{viewport}; {count} bands; client canvas={canvas.winfo_width()}x{canvas.winfo_height()} page={full_height}px; positions end={visible_end}px; full page scroll={'yes' if canvas.winfo_height() < full_height else 'no'}")
                for name in ("Orca LP","Bands","Metrics & Fees","AI Advisor","Settings"):
                    preview.tabs.set(name)
                    for _ in range(3):
                        preview.update()
                    tab = preview.tabs.tab(name)
                    assert tab.winfo_width() > 0 and tab.winfo_height() > 0
                print(f"{viewport}: all tabs constructed and selectable")
            preview.tabs.set("Overview")
            preview.portfolio.errors = ["MOCK: " + "long warning " * 30]
            preview._update_overview(preview.portfolio)
            assert "long warning" in preview.overview_errors.get("1.0","end")
            print("PASS: long warning retained in scrollable textbox.")
            # Real handlers are not called: mutate only synthetic dict and render
            # presentation, assert legacy and Orca active settings remain visible.
            preview.settings.update(orca_auto_rebalance_enabled=1,orca_auto_live=1,skr_auto_deploy_to_band=1,rotation_enabled=1)
            preview._show_automation_status()
            assert "Config: Orca ON/LIVE" in preview.automation_overview.cget("text")
            assert "Legacy deploy ON" in preview.automation_overview.cget("text")
            assert "monitor enabled" in preview.automation_overview.cget("text")
            preview.settings.update(orca_auto_rebalance_enabled=0,orca_auto_live=0,skr_auto_deploy_to_band=0,rotation_enabled=0)
            preview._show_automation_status()
            assert "Config: Orca off/dry-run" in preview.automation_overview.cget("text")
            assert "Legacy deploy off" in preview.automation_overview.cget("text")
            assert "monitor off" in preview.automation_overview.cget("text")
            assert all(w.winfo_manager() for w in (preview.orca_auto_switch,preview.orca_live_switch,preview.skr_auto_deploy_switch))
            assert not preview.setting_entries["skr_balance"].winfo_manager()
            assert preview.setting_entries["skr_auto_deploy_to_band"].winfo_manager() == "pack"
            assert preview.setting_entries["orca_auto_live"].winfo_manager() == "pack"
            assert "Draft may override OFF" in preview.automation_overview.cget("text")
            def ancestor(widget, target):
                while widget is not None:
                    if widget == target: return True
                    widget = getattr(widget,"master",None)
                return False
            assert ancestor(preview.skr_auto_deploy_switch, preview.orca_tab)
            assert ancestor(preview.orca_live_switch, preview.orca_tab)
            assert ancestor(preview.setting_entries["skr_auto_deploy_to_band"], preview.settings_tab)
            assert ancestor(preview.setting_entries["orca_auto_live"], preview.settings_tab)
            print("PASS: synthetic automation ON/OFF visible; original switches retained in Orca LP; duplicate settings visible; legacy balance hidden.")
            tk.Wm.wm_geometry(preview, "1024x664")
            preview.portfolio.errors = []
            preview.portfolio.orca_positions[0]["value_usd"] = 12345678.90
            preview.portfolio.orca_positions[0]["fees_usd"] = 123456.78
            preview._update_overview(preview.portfolio)
            for _ in range(5):
                preview.update()
                time.sleep(.025)
            assert preview.hot_positions_cards.winfo_width() >= preview.hot_positions_cards.winfo_reqwidth()
            assert any("12,345,678.90" in str(label.cget("text"))
                       for cell in preview.hot_positions_cards.winfo_children()
                       for card in cell.winfo_children()
                       for label in card.winfo_children() if isinstance(label, ctk.CTkLabel))
            print("PASS: long monetary value preserved without horizontal card overflow.")
            # No hot wallet: service's hot LP slot may hold watched regular LP.
            preview.hot_wallet.configured = False
            regular = CapitalOverview(main=WalletCapitalRow("MOCK","main","Mock main",sol=1,usdc=25,
                sol_price_usd=58.13),hot=WalletCapitalRow("","hot","Unconfigured",lp_deployed_usd=3840.50))
            preview._render_capital_panel(regular)
            assert all(preview._capital_metric_labels[key].cget("text") == "—"
                       for key in ("hot_sol","hot_usdc","hot_skr","hot_lp","hot_idle","hot_util"))
            assert "Regular balances" in preview.capital_hint_label.cget("text")
            regular.errors = ["MOCK balance lookup failed"]
            preview._render_capital_panel(regular)
            assert preview.capital_idle_label.cget("text") == "Idle: incomplete"
            assert all(label.cget("text") == "—" for label in preview._capital_metric_labels.values())
            # Actual successful empty differs from errors/disabled/missing.
            empty = PortfolioSummary(wallet="MOCK", fetched_at="MOCK fixture time")
            preview.portfolio = empty
            preview._update_overview(empty)
            preview._update_metrics_tab(empty)
            assert preview.hot_positions_out_label.cget("text") == "No positions returned"
            assert "Model: Unavailable" in preview.overview_activity_labels["metrics"].cget("text")
            failed = PortfolioSummary(wallet="MOCK", fetched_at="MOCK fixture time",
                errors=["RPC balance fetch failed: HTTP 403 (synthetic)"])
            preview.portfolio = failed
            preview._update_overview(failed)
            preview._update_metrics_tab(failed)
            assert preview.hot_positions_total_label.cget("text") == "Value —"
            assert preview.card_labels["total_value"].cget("text") == "—"
            assert "Model: Unavailable" in preview.overview_activity_labels["metrics"].cget("text")
            assert "Model unavailable" in preview.fees_summary_label.cget("text")
            failed.orca_positions = positions[:1]
            preview._update_overview(failed)
            assert preview.card_labels["positions_count"].cget("text") == "1 rpt."
            assert preview.hot_positions_total_label.cget("text")=="Value —"
            assert any(label.cget("text") == "Value / fees not verified"
                       for cell in preview.hot_positions_cards.winfo_children()
                       for card in cell.winfo_children()
                       for label in card.winfo_children() if isinstance(label,ctk.CTkLabel))
            # Exercise exact existing service coercion without service instantiation.
            import ast
            from types import SimpleNamespace
            st=ast.parse((Path(__file__).resolve().parents[1]/"src/services/portfolio_service.py").read_text())
            fn=next(n for n in ast.walk(st) if isinstance(n,ast.FunctionDef) and n.name=="_orca_rows_from_snapshot");fn.decorator_list=[]
            ns={"Any":object};exec(compile(ast.fix_missing_locations(ast.Module(body=[fn],type_ignores=[])),"service","exec"),ns)
            for rawflag in (None,"false"):
                row=SimpleNamespace(address="MOCK-COERCED",pool_address="OTHER",pool_label="MOCK",liquidity_usd=None,fees_usd=None,apr_24h=None,apr_7d=None,in_range=rawflag,lower_price=57.65,upper_price=58.5,current_price=58.13,edge_pct=None)
                snapshot=SimpleNamespace(positions=[row],pool_apr_24h=99.,pool_apr_7d=88.,pool_address="BASE",pool_label="MOCK")
                rr,m=ns[fn.name](snapshot)
                assert rr[0]["value_usd"]==0 and rr[0]["fees_usd"]==0 and rr[0]["apr_24h"]==99 and rr[0]["in_range"] is bool(rawflag)
                ps=PortfolioSummary(wallet="MOCK",fetched_at="MOCK",orca_positions=rr,
                     total_value_usd=m["orca_value_usd"],total_fees_usd=m["fees_total"],average_apr_24h=m["average_apr_24h"],average_apr=m["average_apr_7d"],in_range_pct=m["in_range_pct"])
                preview.portfolio=ps;preview._update_overview(ps);preview._update_positions_table(ps);preview._update_metrics_tab(ps)
                assert preview.card_labels["total_value"].cget("text")=="—"
                assert preview.card_labels["total_fees"].cget("text")=="—"
                assert preview.card_labels["positions_count"].cget("text")=="1 rpt."
                assert "fallback" in preview.report_context.cget("text")
                assert "Model unavailable" in preview.fees_summary_label.cget("text")
                iid=preview.positions_tree.get_children()[0]
                assert preview.positions_tree.item(iid,"values")[5:7]==("—","—")
                # APR is preserved as reported, not verified, as provenance lost upstream.
                assert "99" in preview.positions_tree.item(iid,"values")[7]
            for value in (None,"false",float("nan")):
                bad=copy.deepcopy(positions[0]);bad["in_range"]=value
                preview._overview_band_quality="reported"
                assert preview._display_range(bad)[0]=="RANGE UNKNOWN"
            # Actual GUI presentation helpers, no service calls.
            pos=SimpleNamespace(address="MOCK-A",pool_label="MOCK",lower_price=57.,upper_price=58.,current_price=58.,in_range=True,liquidity_usd=0)
            preview._orca_menu_quality="reported"
            assert "EDGE UNKNOWN" in preview._orca_position_label(pos) and "—" in preview._orca_position_label(pos)
            pos.current_price=60.;assert "CONFLICT / UNKNOWN" in preview._orca_position_label(pos)
            pos.in_range=None;assert "RANGE UNKNOWN" in preview._orca_position_label(pos)
            preview._overview_band_quality="stale"
            preview._mark_report_views_stale()
            assert "STALE" in preview.orca_position_quality_label.cget("text")
            preview._render_hot_positions_panel(preview._hot_positions_cache);assert preview.capital_graph_state is None
            assert "Stale" in preview.fees_summary_label.cget("text")
            assert all(x.cget("text")=="—" for x in preview._capital_metric_labels.values())
            preview._update_metrics_chart("MOCK")
            assert any("Stale" in x.get_text() for x in preview.ax.texts)
            from src.services.orca_band_service import OrcaBandSnapshot, OrcaPositionView
            pos2=OrcaPositionView("MOCK-A","MOCK-POOL",57.,58.,57.5,True,.4,100.,2.,"MOCK-SOL","MOCK-USDC")
            shot=OrcaBandSnapshot("MOCK","MOCK-POOL","MOCK",57.5,64,1000.,1.,50.,positions=[pos2],
                recommended_range=object(),deposit_plan=object(),fetched_at="MOCK")
            regular.errors=[]
            preview._orca_refresh_timeout_job=None
            with patch.object(preview,"_refresh_capital_async",return_value=None):
                preview._show_orca_snapshot(shot,None)
                assert "Model band/deposit/swap withheld" in preview.orca_detail.get("1.0","end")
                assert "reported" in preview.orca_position_quality_label.cget("text")
                assert preview._selected_orca_position() is pos2
                shot.errors=["synthetic partial"]
                preview._show_orca_snapshot(shot,None)
                assert "partial" in preview.orca_position_quality_label.cget("text")
                assert "partial/unverified" in preview.orca_detail.get("1.0","end")
                shot.errors=[]
                for case in ("403","timeout","null","portfolio403","portfolio-null"):
                    preview._show_orca_snapshot(shot,None)
                    preview._render_capital_panel(regular)
                    if case=="timeout":
                        preview._orca_refreshing=True;preview._orca_refresh_timed_out()
                    elif case=="403":preview._show_orca_snapshot(None,Exception("HTTP 403"))
                    elif case=="null":preview._show_orca_snapshot(None,None)
                    elif case=="portfolio403":preview._on_refresh_complete(None,None,Exception("HTTP 403"))
                    else:preview._on_refresh_complete(None,None,None)
                    assert "STALE" in preview.orca_position_quality_label.cget("text")
                    assert "Stale" in preview.fees_summary_label.cget("text")
                    assert all(x.cget("text")=="—" for x in preview._capital_metric_labels.values())
                    assert preview._selected_orca_position() is pos2
            print("PASS: fresh/partial model withheld; actual callback 403/timeout/null both report sources mask stale views and preserve lookup.")
            print("PASS: stale tabs mask fee/capital/chart; dropdown edge/conflict/invalid flag unknown.")
            print("PASS: actual service coerces missing fields; zero/default amounts masked, positive APR report remains visible with fallback context; raw invalid flags unknown.")
            print("PASS: regular fallback, missing hot balances, partial capital, empty success, disabled/error and partial bands.")

        finally:
            preview._set_motion(True)
            preview.destroy()
            assert preview._motion_id is None and not preview._motion_enabled
    else:
        tk.Wm.wm_geometry(preview, args.size)
        preview.update_idletasks()
        preview.deiconify()
        if args.motion:preview._set_motion(True)
        tk.Wm.wm_geometry(preview, args.size)
        preview.after(250, lambda: print(f"Native client: {preview.winfo_width()}×{preview.winfo_height()} Tk logical pixels; screen: {preview.winfo_screenwidth()}×{preview.winfo_screenheight()}", flush=True))
        preview.mainloop()


if __name__ == "__main__":
    main()
