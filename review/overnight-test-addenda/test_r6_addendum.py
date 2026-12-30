"""Read-only acceptance addendum against frozen R6; synthetic only."""
import sys,unittest,os
from pathlib import Path
from unittest.mock import patch
root=Path(os.environ["CLMM_R6_REVIEW_ROOT"]).resolve()
sys.path.insert(0,str(root));sys.path.insert(0,str(root/"tests"))
from mock_dashboard_preview import Preview,ui
from src.models import PortfolioSummary
from src.services.orca_band_service import OrcaPositionView,OrcaBandSnapshot
from src.services.wallet_capital_service import WalletCapitalRow,CapitalOverview
import copy
class TestNative(unittest.TestCase):
 def setUp(self):
  self.p=Preview(check=True);self.p._orca_refresh_timeout_job=None
  self.p.update_idletasks()
  self.rows=[
   dict(address="MOCK-R6-I",pool_address="MOCK-P",pair="MOCK",value_usd=100.,fees_usd=1.,lower_price=50.,upper_price=60.,current_price=55.,in_range=True,edge_pct=1.,apr_24h=10.,apr_7d=9.),
   dict(address="MOCK-R6-O",pool_address="MOCK-P",pair="MOCK",value_usd=300.,fees_usd=2.,lower_price=50.,upper_price=60.,current_price=61.,in_range=False,edge_pct=1.,apr_24h=10.,apr_7d=9.)]
  self.summary=PortfolioSummary(wallet="MOCK",fetched_at="MOCK-PORTFOLIO",orca_positions=copy.deepcopy(self.rows),total_value_usd=400.,total_fees_usd=3.,in_range_pct=99.,orca_pool_price_history_7d=[51.,52.,53.])
  self.shot=OrcaBandSnapshot("MOCK","MOCK-P","MOCK",55.,64,1000.,1.,50.,positions=[
   OrcaPositionView("MOCK-R6-I","MOCK-P",50.,60.,55.,True,1.,100.,1.,"MOCK-A","MOCK-B"),
   OrcaPositionView("MOCK-R6-O","MOCK-P",50.,60.,61.,False,1.,300.,2.,"MOCK-A","MOCK-B")],fetched_at="MOCK-ORCA")
  self.cap=CapitalOverview(main=WalletCapitalRow("MOCK","main","Mock main",sol=2.,usdc=25.),hot=WalletCapitalRow("MOCK","hot","Mock hot",sol=1.,usdc=50.))
 def tearDown(self):self.p.destroy()
 def test_weighting_and_conflict(self):
  p=self.p
  self.assertEqual(p._display_range(self.rows[0],quality="reported")[0],"REPORTED IN")
  self.assertEqual(p._display_range(self.rows[1],quality="reported")[0],"REPORTED ABOVE")
  self.assertEqual(p._display_range(self.rows[0],quality="partial")[0],"RANGE UNKNOWN")
  p.portfolio=self.summary;p._update_overview(self.summary)
  # 100/(100+300)=25%, not 33.33%. Explicit independent 100/300 total=33.33% case below.
  self.assertEqual(p.card_labels["in_range"].cget("text"),"25.00%")
  self.assertEqual(p.capital_graph_state,(100.,300.,0.))
  v=copy.deepcopy(self.summary);v.orca_positions[1]["value_usd"]=200.
  p._update_overview(v)
  self.assertEqual(p.card_labels["in_range"].cget("text"),"33.33%")
  self.assertEqual(p.capital_graph_state,(100.,200.,0.))
  v.orca_positions[0]["in_range"]=False;p._update_overview(v)
  self.assertEqual(p._display_range(v.orca_positions[0],quality="reported")[0],"CONFLICT / UNKNOWN")
  self.assertEqual(p.card_labels["in_range"].cget("text"),"—")
  self.assertEqual(p.capital_graph_state,(0.,200.,100.))
  edge=copy.deepcopy(self.rows[0]);edge["current_price"]=59.999999
  self.assertEqual(p._display_range(edge,quality="reported")[0],"EDGE UNKNOWN")
 def test_portfolio_failure_then_orca_own_response(self):
  p=self.p
  p._on_refresh_complete(self.summary,self.cap,None)
  self.assertTrue(p.ax.lines)
  p._on_refresh_complete(None,None,Exception("MOCK 403"))
  self.assertFalse(p.ax.lines)
  p._update_metrics_chart("MOCK")
  self.assertFalse(p.ax.lines);self.assertTrue(any("Stale" in x.get_text() for x in p.ax.texts))
  with patch.object(p,"_refresh_capital_async",return_value=None) as deferred:
   p._show_orca_snapshot(self.shot,None)
   deferred.assert_called_once()
  self.assertFalse(p._orca_report_stale)
  self.assertTrue(p._portfolio_report_stale)
  self.assertIn("reported",p.orca_position_quality_label.cget("text"))
  self.assertEqual(p.card_labels["total_value"].cget("text"),"—")
  self.assertTrue(all(x.cget("text")=="—" for x in p._capital_metric_labels.values()))
  p._update_metrics_chart("MOCK");self.assertFalse(p.ax.lines)
  self.assertEqual(p.capital_graph_state,(100.,300.,0.))
  p._render_capital_panel(self.cap) # independently validated fake capital completion
  self.assertIn("2.0000",p._capital_metric_labels["main_sol"].cget("text"))
  self.assertTrue(p._portfolio_report_stale)
 def test_orca_failure_then_portfolio_own_response(self):
  p=self.p
  with patch.object(p,"_refresh_capital_async",return_value=None):
   p._show_orca_snapshot(self.shot,None)
   p._show_orca_snapshot(None,Exception("MOCK 403"))
  self.assertIn("STALE",p.orca_position_quality_label.cget("text"))
  p._on_refresh_complete(self.summary,self.cap,None)
  self.assertTrue(p._orca_report_stale)
  self.assertFalse(p._portfolio_report_stale)
  self.assertIn("STALE",p.orca_position_quality_label.cget("text"))
  self.assertIn("Stale",p.orca_summary_label.cget("text"))
  self.assertTrue(p.ax.lines)
  self.assertEqual(p.capital_graph_state,(100.,300.,0.))
  self.assertEqual(p.card_labels["total_value"].cget("text"),"$400.00")
if __name__=="__main__":unittest.main(verbosity=2)
