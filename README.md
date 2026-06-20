# CLMM Band Manager Dashboard

Standalone Windows desktop dashboard for monitoring Concentrated Liquidity Market Maker (CLMM) positions on Solana. MVP focuses on **Kamino auto-leveled strategies** with Jupiter quote integration for balancing swaps.

**Project ID:** CLMM-DASH-001  
**Status:** MVP ready for iteration

## Features (MVP)

- **Overview** — total CLMM value, fees harvested, weighted APR, in-range %, PnL summary
- **Positions** — Kamino strategy table with range, price, in-range status, value, fees, PnL/IL estimates
- **Metrics & Fees** — fees vs estimated rebalance/swap costs, 7d price-vs-range chart, **live multi-venue swap comparison**
- **Settings** — band width prefs, rebalance thresholds, slippage, auto-refresh, API keys, RPC URL
- **AI Advisor** — SKR rotation plan, conservative CLMM guidance, optional LLM narrative
- **SKR Strategy** — multi-site price watch, tranche sell signals, swap routing, Kamino vault deploy plan

Monitoring is read-only. Auto-rebalance and SKR rotation optionally sign with a
local **hot wallet** you create/unlock in the app. Unattended execution is gated
by: a master enable switch, a per-action USD cap (`max_auto_trade_usd`), a
live/dry-run toggle (`orca_auto_live`), preflight simulation on by default, and a
cooldown between actions.

### What's new (auto-management build)

- **AI/TA band sizing** — band width is set from SOL/USDC realized volatility,
  ATR and RSI (`ta_*` settings), not a fixed percentage.
- **Best-DEX routing on rebalance** — auto swaps compare all enabled DEXs and
  route via the best quote (`orca_auto_route_best_dex`).
- **Rebalance cost ledger** — every auto action records swap fee + slippage +
  gas vs fees harvested; the Orca tab shows total "money lost to rebalancing"
  and net.
- **SKR → band loop** — `skr_auto_deploy_to_band` sells an SKR tranche to USDC on
  favorable signals and the same cycle deploys it into the SOL/USDC band.
- **Reliability** — atomic/locked state writes, HTTP retries with backoff,
  deterministic percent/APR conversions, and defensive portfolio loading.

## Quick Start

### Run from source

```powershell
cd artifacts\clmm-dashboard
python -m pip install -r requirements.txt
python dashboard.py
```

1. **Connect Nord VPN** (Kamino API is geo-blocked in some regions).
2. Launch the dashboard.
3. Paste your Solana wallet public key in the header (or save a default in **Settings**).
4. Click **Refresh** (or use **Settings → Test Kamino Connection** first).
5. Review tabs for positions, fees, and range charts.

### Test wallet

The Kamino docs sample wallet has a small live position and works for smoke testing:

```
HrwbdQYwSnAyVpVHuGQ661HiNbWmGjDp5DdDR9YMw7Bu
```

## Build Windows `.exe`

```powershell
cd artifacts\clmm-dashboard
.\build.bat
```

Output: `dist\CLMM-Dashboard.exe`

Settings and logs are stored under `%APPDATA%\CLMMDashboard\` when running the packaged app.

### Manual PyInstaller command

```powershell
python -m PyInstaller --noconfirm --onefile --windowed --name CLMM-Dashboard ^
  --collect-all customtkinter --collect-all matplotlib dashboard.py
```

## Nord VPN (required for Kamino in some regions)

Kamino's public API (`api.kamino.finance`) may return HTTP 403 without a VPN. This dashboard does **not** bundle a VPN — use your existing Nord VPN setup.

### Recommended workflow

1. Open **Nord VPN** and connect (any region that reaches Kamino — US/EU typically work).
2. Launch `CLMM-Dashboard.exe` or `python dashboard.py`.
3. On startup, the status bar checks Kamino reachability automatically.
4. Use **Settings → Test Kamino Connection** if refresh fails.

The app routes HTTP through your **system VPN tunnel** automatically when Nord is connected. No proxy config is needed for normal use.

### Optional: Nord SOCKS5 proxy

If you use Nord's proxy service instead of the full tunnel, set **Proxy URL** in Settings:

```
socks5://USERNAME:PASSWORD@amsterdam.nl.socks.nordhold.net:1080
```

Requires the `PySocks` package (included in `requirements.txt`). Pick your closest Nord SOCKS server from the Nord account dashboard.

## Configuration

| Setting | Default | Purpose |
|---------|---------|---------|
| `wallet` | empty | Default Solana public key |
| `proxy_url` | empty | Optional HTTP/SOCKS5 proxy (Nord proxy mode) |
| `band_width_pct` | 10 | Preferred band width target |
| `rebalance_edge_pct` | 5 | Alert when price is within this % of range edge |
| `jupiter_slippage_bps` | 50 | Default Jupiter slippage |
| `auto_refresh_seconds` | 300 | Auto-refresh interval (0 = off) |
| `rpc_url` | public mainnet RPC | Used to discover Kamino share token balances |
| `kamino_api_key` | optional | Kamino API key if rate-limited |
| `jupiter_api_key` | optional | Jupiter API key for higher limits |

Settings file: `settings.json` in the app data directory (or project root when running from source).

## Data Sources

| Source | Usage |
|--------|-------|
| [Kamino Public API](https://api.kamino.finance) | Strategies, metrics, ranges, PnL, fees |
| Solana RPC | Wallet SPL token balances (Kamino share mints) |
| [Jupiter Swap API v2](https://developers.jup.ag/docs/api-reference/swap/order) | Read-only swap quotes |
| [Kamino KSwap API](https://api.kamino.finance/kswap) | Multi-router quotes (Raydium, Metis, DFlow, Titan, …) |
| [Raydium Trade API](https://transaction-v1.raydium.io) | Direct Raydium swap quotes |

### Swap routing logic

The **Compare Live Quotes** panel fetches quotes in parallel and ranks by best guaranteed output:

1. **Kamino KSwap** — live calls across configured routers (`raydium`, `metis`/Jupiter, `dflow`, `titan`, `openOcean`, `autobahn`, …)
2. **Jupiter API** — Ultra/Metis aggregator with route labels (often includes Orca, Meteora, Raydium pools)
3. **Raydium API** — direct Raydium route compute

The best row is highlighted with a recommendation showing the spread vs the next-best option. Configure routers in **Settings → Swap Routers**.

Orca and other DEX liquidity often appears inside Jupiter/Kamino Metis route labels when those pools win on price.

## AI Advisor & SKR rotation

The **AI Advisor** tab helps rotate large SKR positions (default: 1,140,000 Seeker SKR) into lower-risk opportunities:

1. Set **Risk profile** (conservative / balanced / growth)
2. Configure **SKR balance** and mint in Settings (auto-read from wallet when connected)
3. Click **Generate Guidance** for tranche-based exit plan + CLMM deployment suggestions
4. Optional: set **AI API key** (OpenAI, xAI/Grok, OpenRouter) for a narrative 7-day plan

Guidance is **informational only** — not financial advice. Always verify the SKR mint (`SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3` for Solana Mobile Seeker).

## SKR Smart Rotation (SKR Strategy tab)

Automated **monitoring** (not on-chain execution yet):

1. Polls SKR price from **DexScreener**, **Jupiter**, **Kamino** (+ optional Birdeye)
2. Signals small tranche sells on **recovery bounces** or **take-profit** price
3. Pauses on **sharp drops** or below your **price floor**
4. Fetches **best swap route** for the tranche (Kamino KSwap / Jupiter / Raydium)
5. Recommends a **Kamino USDC vault** for proceeds
6. **Mark Tranche Done** logs progress after you execute in your wallet

Default pilot: **$500/tranche**, min **48h** between tranches. Rebuild `.exe` after updates: `.\build.bat`

### Position discovery flow

1. Fetch all LIVE Kamino strategies (cached ~2 min).
2. Read wallet SPL token accounts via RPC (single call).
3. Match share mints to active Kamino strategies.
4. Parallel-fetch per-position metrics, PnL, and fees.

## Extending

### Add direct Orca positions

1. Add `src/services/orca_client.py` using Orca Whirlpool SDK or an indexer (Helius/Birdeye).
2. Extend `PortfolioService.fetch_portfolio()` to merge Orca positions into `PortfolioSummary`.
3. Add a source column in the Positions table.

### Add TA signals for band positioning

1. Store signal rules in `settings.json` (e.g. RSI thresholds, volatility regime).
2. In `PortfolioService`, compute suggested band width from your rules.
3. Surface suggestions in the position detail panel and/or a new **Signals** tab.

### Enable rebalances (post-MVP)

1. Integrate wallet adapter (Phantom/Solflare) or local keypair signing.
2. Use Kamino transaction endpoints + Jupiter `/order` with `taker` for swap+deposit flows.
3. Gate all write actions behind explicit user confirmation.

## Project Layout

```
artifacts/clmm-dashboard/
├── dashboard.py          # Entry point
├── requirements.txt
├── build.bat
├── README.md
└── src/
    ├── config_store.py   # Settings persistence
    ├── cache.py          # TTL cache for API responses
    ├── models.py         # Data classes
    ├── services/
    │   ├── kamino_client.py
    │   ├── jupiter_client.py
    │   ├── solana_client.py
    │   └── portfolio_service.py
    └── ui/
        └── app.py        # CustomTkinter UI
```

## Risks & Limitations (MVP)

- **In-range %** is approximated from Kamino 7d range history snapshots, not tick-level history.
- **IL estimate** = PnL − fees − rewards (rough; not a precise IL model).
- **Public RPC** can rate-limit; use a dedicated RPC URL in Settings for production monitoring.
- **Kamino API** requires VPN in some regions — connect Nord VPN before use.
- **Orca SOL/USDC positions** are supported (discovery, range, auto-rebalance).
  Kamino strategies remain monitor-only.
- **TA band sizing** needs candle history (CoinGecko keyless, or Birdeye with a
  key); if unavailable it falls back to the fixed `band_width_pct`.
- **Cost ledger** uses estimated gas/slippage, not exact on-chain settlement
  amounts — treat "money lost to rebalancing" as a close estimate.

## Acceptance Checklist

- [x] Loads Kamino positions for a test wallet
- [x] Shows current range + in-range status
- [x] Fees harvested visible with cost comparison
- [x] Refresh runs in background without blocking UI
- [x] Dark mode CustomTkinter layout
- [x] PyInstaller build script included

## License

Personal trading tool for DeNelle Studios. Extend and iterate as needed.