# CLMM Bands — Project Memory (share with Claude)

> **Purpose:** Handoff doc for Claude (or any assistant) to continue work on this repo without re-discovering context.  
> **Last updated:** 2026-07-01  
> **Repo:** https://github.com/samanthadenelle-create/CLMMBands.git  
> **Local path:** `C:\Users\Kayden-Laptop\.grok\worktrees\artifacts-clmm-dashboard\clmm-bands`  
> **Built exe:** `C:\Users\Kayden-Laptop\.grok\worktrees\artifacts-clmm-dashboard\clmm-bands\dist\CLMM-Dashboard.exe`

---

## What this app is

Windows desktop app (**CLMM Band Manager**) for managing **Orca CLMM liquidity bands** on Solana with a **local hot wallet** for signing auto-rebalance and manual close/reopen actions.

The user's actual workflow is **Orca-only for LP** — not Kamino pools. Kamino/Jupiter are used for **swap routing and quotes only**.

---

## Wallet architecture (critical)

| Wallet | Role |
|--------|------|
| **Main wallet** (header Connect / paste) | Holds **SKR**, monitoring, browser signing for "Fund from wallet" transfers |
| **Hot wallet** (generated/imported in app) | **Only** Orca LP bands (~$500 band), auto-rebalance signing, withdraw to main |

**User rules:**
- SKR stays on main Jupiter wallet
- Hot wallet is funded via round-trip test (small transfer in/out) before full band deposit
- Hot wallet must be **unlocked** for close/rebalance/auto-rebalance
- App must stay open overnight for auto-rebalance while unlocked

---

## UI layout (top → bottom)

1. **Header** — main wallet connect, VPN check, Refresh
2. **Capital Overview** — prominent balances + utilization
   - **Hot wallet column:** SOL, USDC, SKR, In LP, Idle, Utilization bar
   - **Main wallet column:** SKR liquid, SKR staked, USDC, SOL, Idle capital, SKR total USD
   - **Unlock Hot Wallet / Lock** buttons on summary bar
   - Hint text (e.g. SKR sold → USDC on main, idle capital on hot)
3. **Tabs** (expand to fill)
   - Overview → Orca LP → Bands → Metrics & Fees → SKR Strategy → AI Advisor → Settings
4. **Hot Wallet Positions** (bottom, always visible) — visual cards per band
   - Green = IN RANGE, Red = OUT OF BOUNDS
   - Range bar with price marker dot
   - OOB bands listed first

### Orca LP tab (numbered workflow)

1. Hot wallet — Generate / Import / Unlock / Lock / Remove
2. Fund hot wallet — SOL/USDC transfer from main (browser approve) or withdraw back
3. Pool & positions — Refresh, position dropdown, Close selected / Close & reopen
4. Create new band — SOL deposit (0=auto), Create band
5. Auto-rebalance — enable, timing, OOB-only toggle, tight bands, edge trigger

### Bands tab

- Table of all Orca positions + **Close selected / Close & reopen** action bar

---

## Features implemented (recent sessions)

### Fund / withdraw (`wallet_transfer_service.py`)
- Fund from main wallet (browser WalletConnect)
- Withdraw to main / Withdraw max (hot wallet local signing)

### Orca-only overview (`portfolio_service.py`)
- Overview always uses hot wallet Orca bands (not Kamino)
- Cards: band value, pool fee APR 24h/7d, fees, in-range %

### Multi-pool position support (`orca_band_service.py`)
- `orca_monitor_all_pools` (default 1) — all Orca pools on hot wallet
- Per-position `pool_address`, `pool_label`, `current_price`

### Manual position close (`orca_auto_rebalance_service.py`)
- `close_position(keypair, position, reopen=False)`
- Uses correct `position.pool_address` (not just configured primary pool)
- UI: dropdown on Orca LP tab + Bands tab actions

### Auto-rebalance: OOB-only (`pick_rebalance_target`)
- `orca_auto_rebalance_oob_only` (default 1) — only acts on **out-of-range** bands
- Picks furthest OOB (max edge_pct among OOB)
- Legacy mode (off): nearest edge vs threshold

### Capital overview (`wallet_capital_service.py`)
- Fetches SOL/USDC/SKR on both wallets via RPC
- Staked SKR from Solana Mobile stake API
- Hot LP deployed USD from Orca positions
- Idle vs utilized capital + hints

### UI polish
- Numbered Orca LP workflow sections
- Visual position cards
- Capital panel with unlock on summary
- Hot positions panel moved to **bottom** of window

---

## Key config settings (`config_store.py`)

```python
# Orca
orca_sol_usdc_pool = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"  # main SOL/USDC
orca_monitor_all_pools = 1
orca_auto_rebalance_oob_only = 1
orca_auto_rebalance_enabled = 0
orca_auto_rebalance_seconds = 300
orca_auto_min_hours_between = 1
orca_auto_bypass_cooldown = 0
orca_tight_bands = 0
orca_tight_edge_pct = 2.0
orca_auto_live = 0          # 0=dry-run, 1=live signing
max_auto_trade_usd = 500.0
orca_auto_route_best_dex = 1

# Bands
band_width_pct = 10.0
rebalance_edge_pct = 5.0
ta_range_enabled = 1        # volatility-based band width

# SKR
skr_mint = "SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3"
skr_balance = 1140000       # manual fallback
skr_auto_deploy_to_band = 0
```

---

## Key source files

| File | Purpose |
|------|---------|
| `dashboard.py` | Entry point |
| `src/ui/app.py` | All UI (large file) |
| `src/services/orca_band_service.py` | Orca API, positions, deposit plan, bands |
| `src/services/orca_auto_rebalance_service.py` | Auto cycle, manual close, `pick_rebalance_target` |
| `src/services/orca_position_opener.py` | Open/close/swap tx build + execute |
| `src/services/wallet_transfer_service.py` | Main ↔ hot SOL/USDC transfers |
| `src/services/wallet_capital_service.py` | Capital overview balances |
| `src/services/portfolio_service.py` | Orca-first overview |
| `src/services/hot_wallet_store.py` | Encrypted local hot wallet |
| `src/config_store.py` | Settings persisted to app data dir |
| `build.bat` | Build `dist\CLMM-Dashboard.exe` |

---

## User workflow (happy path)

1. **Orca LP tab** → Generate hot wallet → Unlock with password
2. Connect **main wallet** in header → **Fund from wallet** (small SOL test)
3. **Withdraw to wallet** to confirm round-trip
4. **Refresh** (header) — loads capital overview + position cards
5. **Create band** on Orca LP (or fund more then create ~$500 band)
6. Enable **auto-rebalance** + **OOB-only**; leave app open, hot wallet unlocked
7. If band goes OOB: pick from dropdown → **Close & reopen**, or let auto handle it

### Reading capital utilization

- **Main USDC high + SKR liquid low** → SKR may have been sold; fund hot wallet to deploy
- **Hot Idle high** → capital not in LP; create/widen band
- **Hot In LP + low Idle** → capital deployed
- **Utilization %** on hot wallet = LP deployed / (LP + idle wallet liquid)

---

## Build & run

```powershell
cd C:\Users\Kayden-Laptop\.grok\worktrees\artifacts-clmm-dashboard\clmm-bands
python -m pip install -r requirements.txt
python dashboard.py
```

```powershell
.\build.bat
# Output: dist\CLMM-Dashboard.exe
```

Wallet bridge vendor build runs inside `build.bat` (`src/wallet_bridge` npm).

---

## Tests

```powershell
python tests/test_orca_overview.py
python tests/test_orca_position_select.py
python tests/test_wallet_capital.py
python tests/test_wallet_transfer.py
```

---

## Git

- **Remote:** `https://github.com/samanthadenelle-create/CLMMBands.git`
- **Branch:** `main`
- **Latest commit (at handoff):** `1ba67fd` — Orca overview, hot wallet transfers, manual OOB close  
- **Note:** UI polish + capital panel + layout changes after that commit may be **uncommitted local changes** — run `git status` before sharing repo state.

---

## Known constraints / gotchas

- **Orca API** returns positions nested at `data.positions` (fixed in `_extract_position_rows`)
- **Tight bands** enforce min 3% width; narrow ranges can fail deposit quote
- **Auto-rebalance** only runs while app is open and hot wallet unlocked
- **Solana RPC** must be enabled in Settings for balances and transfers
- **Kamino API** geo-blocked in some regions (VPN); user uses Kamino for swaps only, not LP
- Packaged app settings live under `%APPDATA%\CLMMDashboard\`

---

## Suggested next work (if continuing)

- Commit + push latest UI/capital panel changes
- Rebuild exe after UI changes
- Optional: persist last capital snapshot offline when RPC fails
- Optional: SKR sell detection vs previous refresh (delta USDC/SKR)
- Optional: click position card to pre-select in Orca LP dropdown

---

## Prompt snippet for Claude

Copy this when starting a new Claude chat:

```
I'm working on CLMM Bands (Orca LP dashboard for Solana). Read PROJECT_MEMORY.md in the repo root.

Setup: Main wallet holds SKR; hot wallet holds Orca CLMM bands (~$500). Kamino is swap routing only, not LP.

Key needs: OOB auto-rebalance, manual position close across all pools, capital overview (idle vs deployed), visual hot wallet position cards at bottom of app.

Repo: https://github.com/samanthadenelle-create/CLMMBands.git
```