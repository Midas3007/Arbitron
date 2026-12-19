/**
 * Arbitron Operations Dashboard HTML (served by devServer.ts).
 *
 * Theme derived directly from assets/logo.svg and media/launch-film/film.html:
 *   Canvas #07080b + 32px technical grid, surfaces #0e1117 / #131720, hairline #232934,
 *   steel #e6e9ee, muted #8b919b, Base #0052ff / #3d7bff, Arbitrum #28a0f0,
 *   nominal #7ee0a1, signal alert #ff2a3d.
 * Typography: Plus Jakarta Sans (UI & headings) + JetBrains Mono (tabular data & code).
 */
export const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Arbitron — Operations Dashboard</title>
  <meta name="description" content="Multi-chain EVM arbitrage & liquidation engine operations dashboard, live free-RPC latency prober, trade ledger viewer, and on-chain transaction inspector." />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Plus+Jakarta+Sans:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <style>
    :root {
      --bg: #07080b;
      --surface: #0e1117;
      --surface-2: #141923;
      --border: #232934;
      --border-strong: #3a3f48;
      --text: #e6e9ee;
      --steel: #d9dde3;
      --muted: #8b919b;
      --dim: #6b717c;
      --base: #0052ff;
      --base-light: #3d7bff;
      --arb: #28a0f0;
      --green: #7ee0a1;
      --amber: #f5b942;
      --red: #ff2a3d;
      --sans: 'Plus Jakarta Sans', system-ui, -apple-system, sans-serif;
      --mono: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --ease: cubic-bezier(0.16, 1, 0.3, 1);
    }

    * { box-sizing: border-box; }
    html, body { height: 100%; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.55;
      letter-spacing: 0.01em;
      background-image:
        linear-gradient(rgba(255, 255, 255, 0.028) 1px, transparent 1px),
        linear-gradient(90deg, rgba(255, 255, 255, 0.028) 1px, transparent 1px);
      background-size: 32px 32px;
      -webkit-font-smoothing: antialiased;
    }

    .app {
      display: grid;
      grid-template-columns: 248px minmax(0, 1fr);
      min-height: 100vh;
    }

    /* Sidebar */
    aside {
      background: var(--surface);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      padding: 20px 16px;
      position: sticky;
      top: 0;
      height: 100vh;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 4px 8px 20px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 18px;
      text-decoration: none;
      color: var(--text);
    }
    .brand img {
      width: 34px;
      height: 34px;
      border: 1px solid var(--border-strong);
      flex-shrink: 0;
    }
    .brand-name {
      font-size: 16px;
      font-weight: 700;
      letter-spacing: 0.08em;
      white-space: nowrap;
    }

    .nav {
      display: flex;
      flex-direction: column;
      gap: 4px;
      flex: 1;
    }
    .nav button {
      all: unset;
      box-sizing: border-box;
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 12px;
      font-size: 14px;
      font-weight: 500;
      color: var(--muted);
      cursor: pointer;
      border: 1px solid transparent;
      transition: color 140ms var(--ease), background 140ms var(--ease), border-color 140ms var(--ease);
      white-space: nowrap;
      min-height: 40px;
    }
    .nav button:hover {
      color: var(--text);
      background: rgba(255, 255, 255, 0.03);
    }
    .nav button.active {
      color: var(--text);
      background: var(--surface-2);
      border-color: var(--border);
    }
    .nav button:focus-visible,
    .btn:focus-visible,
    .seg button:focus-visible,
    input:focus-visible,
    select:focus-visible {
      outline: 2px solid var(--arb);
      outline-offset: 2px;
    }

    .sidebar-foot {
      border-top: 1px solid var(--border);
      padding-top: 14px;
      font-size: 12px;
      color: var(--dim);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .sidebar-foot .mono {
      color: var(--muted);
      font-size: 11px;
    }

    /* Main Column */
    .main {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }

    /* Top Bar Contract: Breadcrumb on left, 1 primary action on right */
    header.topbar {
      height: 64px;
      padding: 0 28px;
      border-bottom: 1px solid var(--border);
      background: rgba(7, 8, 11, 0.92);
      backdrop-filter: blur(8px);
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 24px;
    }
    .breadcrumb {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 14px;
      min-width: 0;
    }
    .breadcrumb .root { color: var(--muted); white-space: nowrap; }
    .breadcrumb .sep { color: var(--dim); }
    .breadcrumb .current { color: var(--text); font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .mobile-menu-btn {
      display: none;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 8px 12px;
      font-family: var(--sans);
      font-size: 13px;
      cursor: pointer;
    }

    .content {
      padding: 28px;
      max-width: 1240px;
      width: 100%;
    }

    /* Buttons */
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 9px 18px;
      min-height: 40px;
      font-family: var(--sans);
      font-size: 13px;
      font-weight: 600;
      border: 1px solid transparent;
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
      transition: background 150ms var(--ease), border-color 150ms var(--ease), color 150ms var(--ease);
    }
    .btn-primary {
      background: var(--base);
      color: #ffffff;
      border-color: rgba(255, 255, 255, 0.14);
    }
    .btn-primary:hover { background: var(--base-light); }
    .btn-secondary {
      background: var(--surface-2);
      color: var(--text);
      border-color: var(--border);
    }
    .btn-secondary:hover { border-color: var(--border-strong); background: #1a2130; }
    .btn-danger {
      background: rgba(255, 42, 61, 0.12);
      color: #ff6b79;
      border-color: rgba(255, 42, 61, 0.45);
    }
    .btn-danger:hover { background: rgba(255, 42, 61, 0.22); color: #ffffff; }
    .btn:disabled { opacity: 0.55; cursor: wait; }

    /* Views & Section Rhythm */
    .view { display: none; }
    .view.active { display: block; }

    .view-head {
      display: flex;
      align-items: flex-end;
      justify-content: space-between;
      gap: 20px;
      flex-wrap: wrap;
      margin-bottom: 24px;
    }
    .view-head h1 {
      margin: 0;
      font-size: 24px;
      font-weight: 700;
      letter-spacing: -0.01em;
      text-wrap: balance;
    }
    .view-head p {
      margin: 6px 0 0;
      color: var(--muted);
      max-width: 68ch;
      font-size: 14px;
    }

    .section { margin-top: 28px; }
    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .section-head h2 {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
      color: var(--steel);
    }
    .meta-line {
      font-size: 12px;
      color: var(--muted);
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    /* Single-elevation KPI strip */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 14px;
    }
    .kpi {
      background: var(--surface);
      border: 1px solid var(--border);
      padding: 18px 20px;
    }
    .kpi-label {
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 8px;
    }
    .kpi-value {
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
      font-size: 24px;
      font-weight: 600;
      color: var(--text);
      line-height: 1.2;
    }
    .kpi-sub {
      margin-top: 6px;
      font-size: 12px;
      color: var(--muted);
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
    }

    /* Panels & Tables */
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      padding: 20px;
    }
    .table-wrap {
      background: var(--surface);
      border: 1px solid var(--border);
      overflow-x: auto;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    th {
      text-align: left;
      padding: 11px 14px;
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
      border-bottom: 1px solid var(--border);
      white-space: nowrap;
      background: rgba(255, 255, 255, 0.015);
    }
    td {
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      vertical-align: middle;
      color: var(--steel);
    }
    tbody tr:last-child td { border-bottom: none; }
    tbody tr:hover { background: rgba(255, 255, 255, 0.025); }
    .num {
      text-align: right;
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .mono {
      font-family: var(--mono);
      font-variant-numeric: tabular-nums;
    }

    /* Semantic Text States (paired with text, never hue-only) */
    .state-ok { color: var(--green); font-weight: 600; }
    .state-warn { color: var(--amber); font-weight: 600; }
    .state-err { color: var(--red); font-weight: 600; }
    .chain-base { color: var(--base-light); font-weight: 600; }
    .chain-arb { color: var(--arb); font-weight: 600; }

    /* Segmented Controls & Form Inputs */
    .toolbar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 14px;
    }
    .toolbar-group {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .seg {
      display: inline-flex;
      background: var(--surface);
      border: 1px solid var(--border);
      padding: 3px;
      gap: 2px;
    }
    .seg button {
      background: transparent;
      border: none;
      color: var(--muted);
      padding: 6px 12px;
      min-height: 32px;
      font-family: var(--sans);
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
      transition: background 140ms var(--ease), color 140ms var(--ease);
    }
    .seg button:hover { color: var(--text); }
    .seg button.active {
      background: var(--surface-2);
      color: var(--text);
    }

    input[type="text"], input[type="number"], select {
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 8px 12px;
      min-height: 40px;
      font-family: var(--mono);
      font-size: 13px;
    }
    input[type="text"]::placeholder { color: var(--dim); }
    input.wide { min-width: 340px; flex: 1; }

    /* Two-column grids */
    .split-2 {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
    }

    /* Breaker Banner */
    .halt-banner {
      background: rgba(255, 42, 61, 0.08);
      border: 1px solid rgba(255, 42, 61, 0.4);
      padding: 16px 20px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      margin-bottom: 20px;
    }
    .halt-banner strong { color: #ff6b79; display: block; margin-bottom: 2px; }
    .halt-banner span { color: var(--steel); font-size: 13px; }

    /* Latency Bar */
    .bar-track {
      width: 140px;
      height: 6px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      display: inline-block;
      vertical-align: middle;
      margin-right: 10px;
    }
    .bar-fill {
      height: 100%;
      background: var(--arb);
      transition: width 220ms var(--ease);
    }
    .bar-fill.fast { background: var(--green); }
    .bar-fill.slow { background: var(--amber); }
    .bar-fill.fail { background: var(--red); }

    /* Code / Env block */
    pre.code {
      margin: 0;
      padding: 16px;
      background: #090b10;
      border: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 12.5px;
      line-height: 1.6;
      color: #d6dde8;
      overflow-x: auto;
      white-space: pre;
    }

    /* Toggle rows in Env Builder */
    .toggle-list {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .toggle-row {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 14px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--border);
    }
    .toggle-row:last-child { border-bottom: none; padding-bottom: 0; }
    .toggle-row label { cursor: pointer; display: block; font-weight: 600; font-size: 13px; }
    .toggle-row .desc { font-size: 12px; color: var(--muted); margin-top: 2px; }
    .toggle-row input[type="checkbox"] {
      width: 18px;
      height: 18px;
      accent-color: var(--base);
      cursor: pointer;
      margin-top: 2px;
      flex-shrink: 0;
    }

    /* Empty state */
    .empty {
      padding: 36px 24px;
      text-align: center;
      color: var(--muted);
    }
    .empty strong { display: block; color: var(--text); font-size: 15px; margin-bottom: 6px; }
    .empty p { margin: 0 auto 16px; max-width: 54ch; font-size: 13px; }

    /* Inspector Key/Value grid */
    .kv-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 14px;
      margin-bottom: 18px;
    }
    .kv-item {
      background: var(--surface);
      border: 1px solid var(--border);
      padding: 14px 16px;
    }
    .kv-item .k { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
    .kv-item .v { font-family: var(--mono); font-size: 14px; font-weight: 600; color: var(--text); word-break: break-all; }

    .link { color: var(--arb); text-decoration: none; }
    .link:hover { text-decoration: underline; }

    .toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      color: var(--text);
      padding: 10px 16px;
      font-size: 13px;
      opacity: 0;
      transform: translateY(8px);
      pointer-events: none;
      transition: opacity 160ms var(--ease), transform 160ms var(--ease);
      z-index: 50;
    }
    .toast.show { opacity: 1; transform: translateY(0); }

    @media (max-width: 1024px) {
      .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .kv-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .split-2 { grid-template-columns: 1fr; }
    }
    @media (max-width: 560px) {
      .kv-grid { grid-template-columns: 1fr; }
    }
    @media (max-width: 840px) {
      .app { grid-template-columns: 1fr; }
      aside {
        position: fixed;
        left: 0;
        top: 0;
        bottom: 0;
        width: 248px;
        z-index: 40;
        transform: translateX(-100%);
        transition: transform 180ms var(--ease);
      }
      aside.open { transform: translateX(0); }
      .mobile-menu-btn { display: inline-flex; }
      header.topbar { padding: 0 16px; }
      .content { padding: 18px 16px; }
      input.wide { min-width: 100%; }
    }
    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; }
    }
  </style>
</head>
<body>
  <div class="app">
    <aside id="sidebar">
      <a href="#overview" class="brand" data-nav="overview">
        <img src="/assets/logo-mark.svg" alt="Arbitron" />
        <span class="brand-name">ARBITRON</span>
      </a>
      <nav class="nav" aria-label="Dashboard sections">
        <button class="active" data-nav="overview">Overview</button>
        <button data-nav="onchain">On-Chain &amp; Rivals</button>
        <button data-nav="ledger">Trade Ledger</button>
        <button data-nav="probe">RPC &amp; Feed Probe</button>
        <button data-nav="inspector">Tx Inspector</button>
        <button data-nav="config">Config &amp; Pools</button>
      </nav>
      <div class="sidebar-foot">
        <div>Atomic Arbitrage &amp; Liquidations</div>
        <div class="mono" id="sidebarMeta">Base 8453 · Arbitrum 42161</div>
      </div>
    </aside>

    <div class="main">
      <header class="topbar">
        <div class="breadcrumb">
          <button class="mobile-menu-btn" id="menuBtn" aria-label="Toggle navigation">Menu</button>
          <span class="root">Arbitron</span>
          <span class="sep" aria-hidden="true">/</span>
          <span class="current" id="crumbCurrent">Overview</span>
        </div>
        <button class="btn btn-primary" id="topProbeBtn">Probe Free RPCs</button>
      </header>

      <main class="content">
        <!-- VIEW 1: OVERVIEW -->
        <section class="view active" id="view-overview">
          <div class="view-head">
            <div>
              <h1>Operations Overview</h1>
              <p>Multi-chain arbitrage registry, circuit-breaker health, and local trade telemetry. All figures reflect live on-disk state and registry definitions.</p>
            </div>
            <button class="btn btn-secondary" id="refreshBtn">Refresh State</button>
          </div>

          <div id="haltArea"></div>

          <div class="kpi-grid" id="overviewKpis">
            <div class="kpi"><div class="kpi-label">Configured Chains</div><div class="kpi-value">—</div><div class="kpi-sub">Loading registry</div></div>
            <div class="kpi"><div class="kpi-label">Allowlisted Tokens</div><div class="kpi-value">—</div><div class="kpi-sub">Hub + 2-hop pairs</div></div>
            <div class="kpi"><div class="kpi-label">Circuit Breakers</div><div class="kpi-value">—</div><div class="kpi-sub">Checking state files</div></div>
            <div class="kpi"><div class="kpi-label">Today Net PnL</div><div class="kpi-value">—</div><div class="kpi-sub">Local ledger</div></div>
          </div>

          <div class="section">
            <div class="section-head">
              <h2>Live On-Chain Pulse (Me vs Rivals)</h2>
              <div class="meta-line" id="overviewOnchainMeta">Pulling live Arbitrum on-chain history &amp; rival activity…</div>
            </div>
            <div class="kpi-grid" id="overviewOnchainKpis">
              <div class="kpi"><div class="kpi-label">Execution Wallet</div><div class="kpi-value">—</div><div class="kpi-sub">Querying public RPC</div></div>
              <div class="kpi"><div class="kpi-label">Owner Portfolio</div><div class="kpi-value">—</div><div class="kpi-sub">ETH + ERC-20s (Aave oracle)</div></div>
              <div class="kpi"><div class="kpi-label">Your On-Chain Fills (24h)</div><div class="kpi-value">—</div><div class="kpi-sub">All deployed executors</div></div>
              <div class="kpi"><div class="kpi-label">Live Rivals (5m Window)</div><div class="kpi-value">—</div><div class="kpi-sub">Scanning multi-pool arbs</div></div>
            </div>
            <div style="margin-top:10px;display:flex;justify-content:flex-end">
              <button class="btn btn-secondary" id="openOnchainViewBtn">Open Full On-Chain &amp; Rivals Board</button>
            </div>
          </div>

          <div class="section">
            <div class="section-head">
              <h2>Chain Fleet &amp; Execution Routing</h2>
              <div class="meta-line" id="envMetaLine">Loading runtime flags…</div>
            </div>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Chain</th>
                    <th class="num">Chain ID</th>
                    <th class="num">Block Time</th>
                    <th class="num">Tokens (Hubs / +2-Hop)</th>
                    <th class="num">DEX Venues</th>
                    <th>Flash Loan Waterfall</th>
                    <th>Free Sequencer Fan-Out</th>
                  </tr>
                </thead>
                <tbody id="chainTableBody"></tbody>
              </table>
            </div>
          </div>

          <div class="section">
            <div class="section-head">
              <h2>Node CU Budget &amp; Tiered RPC Routing</h2>
              <div class="meta-line" id="budgetMetaLine">Daily allowance resets at 00:00 UTC (01:00 Lagos)</div>
            </div>
            <div class="panel">
              <pre class="code" id="budgetLogLine" style="margin:0 0 16px;padding:12px 14px">node budget: loading…</pre>
              <div class="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Traffic Tier</th>
                      <th>Primary Target</th>
                      <th>Failover / Budget Behavior</th>
                      <th class="num">Today Calls</th>
                    </tr>
                  </thead>
                  <tbody id="budgetTierBody"></tbody>
                </table>
              </div>
            </div>
          </div>

          <div class="section">
            <div class="section-head">
              <h2>Circuit Breaker Status</h2>
              <div class="meta-line" id="breakerDirMeta">Persisted per chain in CB_STATE_DIR</div>
            </div>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Chain</th>
                    <th>State</th>
                    <th class="num">Gas Today</th>
                    <th class="num">PnL Today</th>
                    <th class="num">Lost Races</th>
                    <th class="num">Faults</th>
                    <th class="num">Action</th>
                  </tr>
                </thead>
                <tbody id="breakerTableBody"></tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- VIEW 2: TRADE LEDGER -->
        <section class="view" id="view-ledger">
          <div class="view-head">
            <div>
              <h1>Trade Ledger</h1>
              <p>Live on-chain wins, misses, and reverts from Arbitrum &amp; Base with rival attribution (who took each gap and how), plus local/imported Railway CSV logs.</p>
            </div>
            <div class="toolbar-group">
              <button class="btn btn-primary" id="syncLedgerChainBtn">Sync Chain</button>
              <input type="file" id="csvUpload" accept=".csv,text/csv" hidden />
              <button class="btn btn-secondary" id="importCsvBtn">Import Railway CSV</button>
              <button class="btn btn-secondary" id="exportCsvBtn">Download Filtered CSV</button>
            </div>
          </div>

          <div class="kpi-grid" id="ledgerKpis">
            <div class="kpi"><div class="kpi-label">Trades Loaded</div><div class="kpi-value">0</div><div class="kpi-sub">Loading on-chain attempts…</div></div>
            <div class="kpi"><div class="kpi-label">Win Rate</div><div class="kpi-value">—</div><div class="kpi-sub">0 wins / 0 attempts</div></div>
            <div class="kpi"><div class="kpi-label">Net PnL</div><div class="kpi-value">$0.00</div><div class="kpi-sub">Gross $0.00 · Gas $0.00</div></div>
            <div class="kpi"><div class="kpi-label">Top Gap Taker</div><div class="kpi-value">—</div><div class="kpi-sub">Analyzing missed races</div></div>
          </div>

          <div class="section">
            <div class="toolbar">
              <div class="toolbar-group">
                <div class="seg" id="ledgerSourceSeg">
                  <button class="active" data-source="onchain">On-Chain (Live)</button>
                  <button data-source="local">Local CSV</button>
                </div>
                <div class="seg" id="ledgerChainSeg">
                  <button class="active" data-chain="all">All Chains</button>
                  <button data-chain="arbitrum">Arbitrum</button>
                  <button data-chain="base">Base</button>
                </div>
                <div class="seg" id="ledgerStatusSeg">
                  <button class="active" data-status="all">All</button>
                  <button data-status="won">Won</button>
                  <button data-status="missed">Missed</button>
                  <button data-status="reverted">Reverted</button>
                  <button data-status="dry-run">Dry Run</button>
                </div>
              </div>
              <div class="toolbar-group">
                <select id="ledgerHoursSelect" aria-label="On-chain lookback window">
                  <option value="24" selected>Last 24h</option>
                  <option value="72">Last 72h</option>
                  <option value="168">Last 7d</option>
                </select>
                <select id="ledgerDateSelect" aria-label="Ledger UTC date" style="display:none"></select>
                <input type="text" id="ledgerSearch" placeholder="Filter route, tx, taker, reason…" />
              </div>
            </div>

            <div id="ledgerSourceNote" style="font-size:12px;color:var(--muted);margin-bottom:10px"></div>
            <div class="table-wrap" id="ledgerTableWrap"></div>
          </div>
        </section>

        <!-- VIEW 3: RPC & FEED PROBE -->
        <section class="view" id="view-probe">
          <div class="view-head">
            <div>
              <h1>Free RPC &amp; Sequencer Feed Probe</h1>
              <p>Measure real round-trip latency from this host to free Arbitrum and Base public RPCs plus Arbitrum’s free pre-block sequencer WebSocket.</p>
            </div>
            <button class="btn btn-primary" id="runProbeBtn">Run Live Probe</button>
          </div>

          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Chain</th>
                  <th>Endpoint</th>
                  <th>Status</th>
                  <th>Measured Latency</th>
                  <th>Live Response</th>
                </tr>
              </thead>
              <tbody id="probeTableBody">
                <tr>
                  <td colspan="5">
                    <div class="empty">
                      <strong>No probe measurements yet</strong>
                      <p>Run a live probe to rank free Arbitrum and Base RPCs by actual response time and verify Arbitrum sequencer feed connectivity.</p>
                      <button class="btn btn-primary" id="emptyProbeBtn">Run Live Probe</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="section" id="probeOrderSection" style="display:none">
            <div class="section-head">
              <h2>Fastest-First Free RPC Order (Auto-Ranked)</h2>
              <button class="btn btn-secondary" id="copyRankedBtn">Copy RPC Lines</button>
            </div>
            <pre class="code" id="probeRankedEnv"></pre>
          </div>
        </section>

        <!-- VIEW 4: TX INSPECTOR -->
        <section class="view" id="view-inspector">
          <div class="view-head">
            <div>
              <h1>On-Chain Transaction Inspector</h1>
              <p>Paste any Arbitrum or Base transaction hash from Telegram <code>/last</code> to decode its UnifiedExecutor hops, L2 vs L1 gas split, and revert classification.</p>
            </div>
          </div>

          <div class="panel">
            <div class="toolbar" style="margin-bottom:0">
              <div class="toolbar-group" style="flex:1">
                <div class="seg" id="inspectChainSeg">
                  <button class="active" data-chain="arbitrum">Arbitrum</button>
                  <button data-chain="base">Base</button>
                </div>
                <input type="text" id="inspectHashInput" class="wide" placeholder="0x… (64-hex transaction hash)" />
                <button class="btn btn-primary" id="inspectBtn">Inspect Transaction</button>
              </div>
              <button class="btn btn-secondary" id="sampleTxBtn">Load Sample Arb Tx</button>
            </div>
          </div>

          <div class="section" id="inspectResultArea">
            <div class="table-wrap">
              <div class="empty">
                <strong>Ready to inspect an Arbitron transaction</strong>
                <p>Enter a transaction hash above (or load a sample Arbitrum transaction) to inspect live on-chain receipt fields, decoded swap legs, and lost-race vs fault classification.</p>
              </div>
            </div>
          </div>
        </section>

        <!-- VIEW 5: CONFIG & POOLS -->
        <section class="view" id="view-config">
          <div class="view-head">
            <div>
              <h1>Registry &amp; Zero-Cost Config Builder</h1>
              <p>Browse allowlisted tokens (including newly unlocked non-hub 2-hop starts) and assemble a free-RPC environment config tailored to your chain.</p>
            </div>
          </div>

          <div class="split-2">
            <div class="panel">
              <div class="section-head">
                <h2>Zero-Cost Speed Tuning</h2>
                <div class="seg" id="builderChainSeg">
                  <button class="active" data-chain="arbitrum">Arbitrum</button>
                  <button data-chain="base">Base</button>
                </div>
              </div>
              <div class="toggle-list">
                <div class="toggle-row">
                  <div>
                    <label for="optFeed">Arbitrum Sequencer Feed Trading</label>
                    <div class="desc">Act on Arbitrum’s free pre-block feed (100–350 ms ahead of blocks).</div>
                  </div>
                  <input type="checkbox" id="optFeed" checked />
                </div>
                <div class="toggle-row">
                  <div>
                    <label for="optLocalOnly">Zero-RPC Local Decoder Only (FEED_LOCAL_ONLY)</label>
                    <div class="desc">Decode standard router &amp; V4 swaps locally in &lt;0.2 ms; never call eth_simulateV1.</div>
                  </div>
                  <input type="checkbox" id="optLocalOnly" checked />
                </div>
                <div class="toggle-row">
                  <div>
                    <label for="optFastSend">Fast-Send Behind Feed (FEED_FAST_SEND)</label>
                    <div class="desc">Skip pre-flight eth_call on feed trades; bounded by daily revert cap.</div>
                  </div>
                  <input type="checkbox" id="optFastSend" checked />
                </div>
                <div class="toggle-row">
                  <div>
                    <label for="optFastBlock">Fast-Send on Block Gaps (FAST_SEND_BLOCK)</label>
                    <div class="desc">Also skip eth_call on normal block-triggered gaps using cached state.</div>
                  </div>
                  <input type="checkbox" id="optFastBlock" checked />
                </div>
                <div class="toggle-row">
                  <div>
                    <label for="optFastUnchecked">Allow Fast-Send on V4 / V2 Routes (FAST_SEND_ALLOW_UNCHECKED)</label>
                    <div class="desc">Covers Uniswap V4 routes (~70% of Arbitrum arb volume) with on-chain minProfit.</div>
                  </div>
                  <input type="checkbox" id="optFastUnchecked" checked />
                </div>
                <div class="toggle-row">
                  <div>
                    <label for="optRaceStream">Disable Extra Race Swap WS (RACE_SWAP_STREAM=false)</label>
                    <div class="desc">Saves WebSocket quota when running on a single free WS endpoint.</div>
                  </div>
                  <input type="checkbox" id="optRaceStream" checked />
                </div>
                <div class="toggle-row">
                  <div>
                    <label for="optMinProfit">Minimum Profit Threshold (USD)</label>
                    <div class="desc">Low L2 gas (~$0.01) makes $0.10–$0.25 gaps consistently profitable.</div>
                  </div>
                  <input type="number" id="optMinProfit" value="0.10" step="0.05" min="0" max="50" style="width:96px" />
                </div>
              </div>
            </div>

            <div class="panel" style="display:flex;flex-direction:column">
              <div class="section-head">
                <h2>Generated Environment Variables</h2>
                <button class="btn btn-primary" id="copyBuilderBtn">Copy Config</button>
              </div>
              <pre class="code" id="builderOutput" style="flex:1"></pre>
            </div>
          </div>

          <div class="section">
            <div class="toolbar">
              <div class="toolbar-group">
                <h2 style="margin:0;font-size:15px;font-weight:600">Token Allowlist &amp; Venues</h2>
                <div class="seg" id="registryChainSeg">
                  <button class="active" data-chain="arbitrum">Arbitrum</button>
                  <button data-chain="base">Base</button>
                  <button data-chain="optimism">Optimism</button>
                  <button data-chain="polygon">Polygon</button>
                  <button data-chain="avalanche">Avalanche</button>
                </div>
              </div>
              <input type="text" id="tokenSearch" placeholder="Search symbol or address…" />
            </div>
            <div class="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Symbol</th>
                    <th>Role</th>
                    <th>Class</th>
                    <th class="num">Decimals</th>
                    <th class="num">Max Trade USD</th>
                    <th>Address</th>
                  </tr>
                </thead>
                <tbody id="tokenTableBody"></tbody>
              </table>
            </div>
          </div>
        </section>

        <!-- VIEW 6: LIVE ON-CHAIN & RIVALS -->
        <section class="view" id="view-onchain">
          <div class="view-head">
            <div>
              <h1>Live On-Chain History &amp; Rivals</h1>
              <p>Real-time on-chain balances, executor trades, and rival atomic arbitrage activity pulled directly from free public RPCs without using Alchemy CU quota.</p>
            </div>
            <button class="btn btn-primary" id="syncOnchainBtn">Sync Live On-Chain</button>
          </div>

          <div class="controls">
            <div class="seg" id="onchainChainSeg" role="group" aria-label="On-chain network">
              <button class="active" data-chain="arbitrum">Arbitrum</button>
              <button data-chain="base">Base</button>
            </div>
            <div class="seg" id="onchainHoursSeg" role="group" aria-label="My history window">
              <button class="active" data-hours="24">My 24h</button>
              <button data-hours="72">My 3d</button>
              <button data-hours="168">My 7d</button>
            </div>
            <div class="seg" id="onchainMinutesSeg" role="group" aria-label="Rival scan window">
              <button data-minutes="2">Rivals 2m</button>
              <button class="active" data-minutes="5">Rivals 5m</button>
              <button data-minutes="15">Rivals 15m</button>
            </div>
            <button class="btn btn-secondary" id="toggleAddrConfigBtn">Addresses</button>
          </div>

          <div class="panel" id="onchainAddrPanel" style="display:none;margin-bottom:18px">
            <div class="section-head" style="margin-bottom:12px">
              <h2>Tracked Arbitron Addresses</h2>
              <div class="meta-line">Defaults come from docs/DEPLOYMENTS.md (or env vars). Override to inspect another wallet or executor.</div>
            </div>
            <div class="controls" style="margin-bottom:0">
              <input class="wide" id="ocWalletInput" type="text" placeholder="Execution Wallet (0x...)" aria-label="Execution Wallet" />
              <input class="wide" id="ocOwnerInput" type="text" placeholder="Owner Profit Wallet (0x...)" aria-label="Owner Wallet" />
              <input class="wide" id="ocExecutorInput" type="text" placeholder="Current Executor (0x...)" aria-label="Current Executor" />
              <button class="btn btn-primary" id="applyAddrBtn">Apply &amp; Sync</button>
              <button class="btn btn-secondary" id="resetAddrBtn">Reset Defaults</button>
            </div>
          </div>

          <div id="onchainErrorArea"></div>

          <!-- PART A: MY ON-CHAIN SNAPSHOT & HISTORY -->
          <div class="section">
            <div class="section-head">
              <h2>My On-Chain State &amp; History (Arbitron)</h2>
              <div class="meta-line" id="myOnchainMeta">Waiting for live RPC sync…</div>
            </div>
            <div class="kpi-grid" id="myOnchainKpis">
              <div class="kpi"><div class="kpi-label">Execution Wallet</div><div class="kpi-value">—</div><div class="kpi-sub">Loading on-chain</div></div>
              <div class="kpi"><div class="kpi-label">Owner Portfolio</div><div class="kpi-value">—</div><div class="kpi-sub">ETH + ERC-20s</div></div>
              <div class="kpi"><div class="kpi-label">Executed Fills</div><div class="kpi-value">—</div><div class="kpi-sub">Scanning executors</div></div>
              <div class="kpi"><div class="kpi-label">Executor Contract</div><div class="kpi-value">—</div><div class="kpi-sub">Checking status</div></div>
            </div>
          </div>

          <div class="section">
            <div class="section-head">
              <h2>My Executed On-Chain Trades</h2>
              <div class="meta-line" id="myTradesMeta">Scanning Executed events across deployed UnifiedExecutor contracts</div>
            </div>
            <div class="table-wrap" id="myTradesWrap">
              <div class="empty"><strong>Loading on-chain trade history…</strong><p>Querying free public RPC logs across current and previous Arbitron executors.</p></div>
            </div>
          </div>

          <div class="split-2 section">
            <div>
              <div class="section-head">
                <h2>Owner Wallet Token Balances</h2>
                <div class="meta-line" id="ownerTokensMeta">Live ERC-20 balances priced via Aave V3 oracle</div>
              </div>
              <div class="table-wrap" id="ownerTokensWrap">
                <div class="empty"><strong>Loading token balances…</strong></div>
              </div>
            </div>
            <div>
              <div class="section-head">
                <h2>Recent Gas Top-Ups &amp; Contracts</h2>
                <div class="meta-line" id="myTopUpsMeta">On-chain TopUp events &amp; scanned addresses</div>
              </div>
              <div class="table-wrap" id="myTopUpsWrap">
                <div class="empty"><strong>Loading contract activity…</strong></div>
              </div>
            </div>
          </div>

          <!-- PART B: RIVALS LIVE RACE BOARD -->
          <div class="section" style="margin-top:30px">
            <div class="section-head">
              <h2>Rivals Live Race Board (Me vs Rivals)</h2>
              <div class="meta-line" id="rivalsMeta">Waiting for live swap log scan…</div>
            </div>
            <div class="kpi-grid" id="rivalsKpis">
              <div class="kpi"><div class="kpi-label">Atomic Arb Fills</div><div class="kpi-value">—</div><div class="kpi-sub">Scanning multi-pool swaps</div></div>
              <div class="kpi"><div class="kpi-label">Share (Me vs Top Rival)</div><div class="kpi-value">—</div><div class="kpi-sub">Active operators</div></div>
              <div class="kpi"><div class="kpi-label">Total Arb Gross</div><div class="kpi-value">—</div><div class="kpi-sub">Before gas</div></div>
              <div class="kpi"><div class="kpi-label">Median Gas Price</div><div class="kpi-value">—</div><div class="kpi-sub">Across confirmed arbs</div></div>
            </div>
          </div>

          <div class="section">
            <div class="section-head">
              <h2>Operator Leaderboard</h2>
              <div class="meta-line">Grouped by sending EOA (survives rival contract redeploys). Click an operator to filter fills below.</div>
            </div>
            <div class="table-wrap" id="rivalsLeaderboardWrap">
              <div class="empty"><strong>Scanning recent blocks for atomic arbitrages…</strong><p>Decoding V2/V3/PCS/Aerodrome/Slipstream multi-pool swaps via public RPC.</p></div>
            </div>
          </div>

          <div class="section">
            <div class="section-head">
              <h2>Recent On-Chain Arb Fills (Me &amp; Rivals)</h2>
              <div class="controls" style="margin-bottom:0">
                <div class="seg" id="rivalsActorSeg" role="group" aria-label="Filter actor">
                  <button class="active" data-actor="all">All</button>
                  <button data-actor="me">Me Only</button>
                  <button data-actor="rivals">Rivals Only</button>
                </div>
                <button class="btn btn-secondary" id="clearOpFilterBtn" style="display:none;min-height:32px;padding:4px 10px">Clear Operator Filter</button>
              </div>
            </div>
            <div class="table-wrap" id="rivalsFillsWrap">
              <div class="empty"><strong>Loading live arb fills…</strong></div>
            </div>
          </div>
        </section>
      </main>
    </div>
  </div>

  <div class="toast" id="toast" role="status" aria-live="polite"></div>

  <script>
    const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const fmtUsd = (n) => {
      const v = Number(n) || 0;
      const abs = Math.abs(v);
      const frac = abs > 0 && abs < 0.01 ? 4 : 2;
      return (v < 0 ? '-$' : '$') + abs.toLocaleString('en-US', { minimumFractionDigits: frac, maximumFractionDigits: frac });
    };
    const shortHash = (h) => (h && h.length > 14 ? h.slice(0, 10) + '…' + h.slice(-6) : h || '—');

    const state = {
      view: 'overview',
      overview: null,
      telemetry: null,
      probeResults: null,
      ledgerRows: [],
      ledgerSource: 'onchain',
      ledgerHours: 24,
      ledgerOnchainData: null,
      ledgerOnchainLoading: false,
      ledgerChain: 'all',
      ledgerStatus: 'all',
      ledgerQuery: '',
      inspectChain: 'arbitrum',
      builderChain: 'arbitrum',
      registryChain: 'arbitrum',
      tokenQuery: '',
      onchainChain: 'arbitrum',
      onchainHours: 24,
      onchainMinutes: 5,
      onchainActorFilter: 'all',
      onchainOperatorFilter: '',
      onchainMyData: null,
      onchainRivalsData: null,
      onchainLoading: false,
      onchainLoadedOnce: false,
      onchainCustomAddrs: { wallet: '', owner: '', executor: '' },
    };

    const VIEW_TITLES = {
      overview: 'Overview',
      onchain: 'On-Chain & Rivals',
      ledger: 'Trade Ledger',
      probe: 'RPC & Feed Probe',
      inspector: 'Tx Inspector',
      config: 'Config & Pools',
    };

    let toastTimer;
    function notify(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(toastTimer);
      toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
    }

    function setView(v) {
      if (!VIEW_TITLES[v]) return;
      state.view = v;
      document.querySelectorAll('.view').forEach((el) => el.classList.toggle('active', el.id === 'view-' + v));
      document.querySelectorAll('.nav button').forEach((b) => b.classList.toggle('active', b.dataset.nav === v));
      document.getElementById('crumbCurrent').textContent = VIEW_TITLES[v];
      document.getElementById('sidebar').classList.remove('open');
      if (v === 'onchain' && !state.onchainLoadedOnce && !state.onchainLoading) {
        loadOnchainAll(false);
      }
    }

    document.querySelectorAll('[data-nav]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        setView(el.dataset.nav);
      });
    });
    document.getElementById('menuBtn').addEventListener('click', () => {
      document.getElementById('sidebar').classList.toggle('open');
    });

    async function loadOnchainTrades(forceRefresh) {
      if (state.ledgerOnchainLoading) return;
      state.ledgerOnchainLoading = true;
      const btn = document.getElementById('syncLedgerChainBtn');
      if (btn) { btn.disabled = true; btn.textContent = 'Syncing…'; }
      try {
        const qs = new URLSearchParams({ hours: String(state.ledgerHours) });
        if (state.onchainCustomAddrs.wallet) qs.set('wallet', state.onchainCustomAddrs.wallet);
        if (state.onchainCustomAddrs.owner) qs.set('owner', state.onchainCustomAddrs.owner);
        if (state.onchainCustomAddrs.executor) qs.set('executor', state.onchainCustomAddrs.executor);
        if (forceRefresh) qs.set('refresh', '1');
        const res = await fetch('/api/onchain/trades?' + qs.toString());
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to fetch on-chain trades');
        state.ledgerOnchainData = data;
        if (state.ledgerSource === 'onchain') {
          state.ledgerRows = data.rows || [];
        }
        renderOverview();
        renderLedger();
        if (forceRefresh) notify('Synced ' + (data.rows?.length || 0) + ' on-chain executed trades');
      } catch (e) {
        if (state.ledgerSource === 'onchain') {
          document.getElementById('ledgerSourceNote').textContent = 'On-chain fetch error: ' + (e.message || 'RPC error');
        }
      } finally {
        state.ledgerOnchainLoading = false;
        if (btn) { btn.disabled = false; btn.textContent = 'Sync Chain'; }
      }
    }

    async function loadAll(date) {
      const [ovRes, telRes] = await Promise.all([
        fetch('/api/overview'),
        fetch('/api/telemetry' + (date ? '?date=' + encodeURIComponent(date) : '')),
      ]);
      state.overview = await ovRes.json();
      state.telemetry = await telRes.json();
      if (state.ledgerSource === 'local') {
        state.ledgerRows = state.telemetry.ledger.rows || [];
      } else if (state.ledgerSource === 'onchain' && state.ledgerOnchainData) {
        state.ledgerRows = state.ledgerOnchainData.rows || [];
      }
      renderOverview();
      renderLedgerControls();
      renderLedger();
      renderTokens();
      renderBuilder();
    }

    function renderOverview() {
      const ov = state.overview;
      const tel = state.telemetry;
      if (!ov || !tel) return;

      const totalTokens = ov.chains.reduce((s, c) => s + c.tokens, 0);
      const totalExtra = ov.chains.reduce((s, c) => s + c.nonHubTwoHop, 0);
      const halted = tel.breakers.filter((b) => b.latched);
      const netToday = tel.ledger.summary.netUsd;
      const sentToday = tel.ledger.summary.sent;

      // Halt banner if any local breaker is latched
      const haltArea = document.getElementById('haltArea');
      if (halted.length) {
        haltArea.innerHTML = halted.map((b) =>
          '<div class="halt-banner">' +
            '<div><strong>' + esc(b.chain.toUpperCase()) + ' circuit breaker latched</strong><span>' + esc(b.latched) + '</span></div>' +
            '<button class="btn btn-danger" data-reset-breaker="' + esc(b.chain) + '">Reset ' + esc(b.chain) + ' Breaker</button>' +
          '</div>'
        ).join('');
        haltArea.querySelectorAll('[data-reset-breaker]').forEach((btn) => {
          btn.addEventListener('click', () => resetBreaker(btn.dataset.resetBreaker));
        });
      } else {
        haltArea.innerHTML = '';
      }

      const localSent = tel.ledger.summary.sent;
      const ocTrades = state.ledgerOnchainData;
      const useOcKpi = localSent === 0 && ocTrades && ocTrades.summary;
      const kpiLabel = useOcKpi ? 'On-Chain Trades (' + ocTrades.lookbackHours + 'h)' : 'Local Ledger Today';
      const kpiVal = useOcKpi ? ocTrades.summary.totalNetUsd : netToday;
      const kpiSub = useOcKpi
        ? ocTrades.summary.executedCount + ' won · ' + (ocTrades.summary.missedCount || 0) + ' missed · ' + (ocTrades.summary.revertedCount || 0) + ' rev · ' + ocTrades.summary.lifetimeTxCount + ' lifetime'
        : tel.ledger.summary.wins + ' won / ' + sentToday + ' sent · ' + tel.ledger.summary.dryRuns + ' dry';

      document.getElementById('overviewKpis').innerHTML =
        '<div class="kpi"><div class="kpi-label">Configured Chains</div><div class="kpi-value">' + esc(ov.chains.length) + '</div><div class="kpi-sub">Active env: ' + esc(ov.flags.ENABLED_CHAINS || 'base, arbitrum') + '</div></div>' +
        '<div class="kpi"><div class="kpi-label">Allowlisted Tokens</div><div class="kpi-value">' + esc(totalTokens) + '</div><div class="kpi-sub">+' + esc(totalExtra) + ' non-hub 2-hop starts</div></div>' +
        '<div class="kpi"><div class="kpi-label">Circuit Breakers</div><div class="kpi-value ' + (halted.length ? 'state-err' : 'state-ok') + '">' + (halted.length ? halted.length + ' Halted' : 'Nominal') + '</div><div class="kpi-sub">' + (tel.killSwitchActive ? 'Kill switch active' : 'Kill switch clear') + '</div></div>' +
        '<div class="kpi"><div class="kpi-label">' + esc(kpiLabel) + '</div><div class="kpi-value ' + (kpiVal < 0 ? 'state-err' : kpiVal > 0 ? 'state-ok' : '') + '">' + esc(fmtUsd(kpiVal)) + '</div><div class="kpi-sub">' + esc(kpiSub) + '</div></div>';

      const f = ov.flags;
      document.getElementById('envMetaLine').textContent =
        'Mode: ' + (f.DRY_RUN === 'false' ? 'Live' : 'Dry Run') +
        ' · Feed local-only: ' + f.FEED_LOCAL_ONLY +
        ' · Fast-send: ' + f.FEED_FAST_SEND +
        ' · Block fast-send: ' + f.FAST_SEND_BLOCK +
        ' · Min profit: $' + f.MIN_PROFIT_USD;

      document.getElementById('chainTableBody').innerHTML = ov.chains.map((c) => {
        const cls = c.key === 'base' ? 'chain-base' : c.key === 'arbitrum' ? 'chain-arb' : '';
        return '<tr>' +
          '<td class="' + cls + '">' + esc(c.name) + '</td>' +
          '<td class="num">' + esc(c.chainId) + '</td>' +
          '<td class="num">' + esc(c.blockTimeMs) + ' ms</td>' +
          '<td class="num">' + esc(c.tokens) + ' (' + esc(c.hubs) + ' / +' + esc(c.nonHubTwoHop) + ')</td>' +
          '<td class="num">' + esc(c.venues.length) + '</td>' +
          '<td class="mono">' + esc(c.flashSources.join(' · ') || '—') + '</td>' +
          '<td class="mono">' + esc(c.sequencerTxUrl ? c.sequencerTxUrl.replace(/^https:\\/\\//, '') : 'Configured RPCs') + '</td>' +
        '</tr>';
      }).join('');

      const rb = tel.rpcBudget;
      if (rb && rb.snapshot) {
        const s = rb.snapshot;
        const fmtM = (n) => (n / 1_000_000).toFixed(2) + 'M';
        document.getElementById('budgetLogLine').textContent = rb.logLine;
        document.getElementById('budgetMetaLine').textContent =
          'Month ' + esc(s.month) + ' · ' + s.daysLeftInMonth + ' days left · ' +
          fmtM(s.todayUsedCu) + ' / ' + fmtM(s.dailyAllowanceCu) + ' today (resets 00:00 UTC / 01:00 Lagos)' +
          (rb.present ? '' : ' · no local rpc-budget.json yet');
        const scanTarget = s.scanningOnMain
          ? '<span class="state-ok">Main Node (Alchemy)</span>'
          : '<span style="color:var(--amber)">Public Nodes</span>';
        document.getElementById('budgetTierBody').innerHTML =
          '<tr>' +
            '<td><strong>Critical Execution</strong><div style="font-size:12px;color:var(--muted)">Pre-send check (eth_call / estimateGas) &amp; tx send</div></td>' +
            '<td><span class="state-ok">Main Node (Always)</span></td>' +
            '<td>Stays on main node even after daily budget ends; 2 consecutive errors → 60s public cooldown</td>' +
            '<td class="num">' + esc(s.criticalCallsToday) + '</td>' +
          '</tr>' +
          '<tr>' +
            '<td><strong>Price Scanning &amp; Quotes</strong><div style="font-size:12px;color:var(--muted)">Multicall3 batched reads &amp; feed speculation</div></td>' +
            '<td>' + scanTarget + '</td>' +
            '<td>Uses main node while within 95% daily allowance, then shifts to public nodes until 00:00 UTC</td>' +
            '<td class="num">' + esc(s.scanCallsToday) + '</td>' +
          '</tr>' +
          '<tr>' +
            '<td><strong>Background Watchers</strong><div style="font-size:12px;color:var(--muted)">Pool watcher, 3-way reconcile, safety checks, 4s quiet poll</div></td>' +
            '<td><span style="color:var(--arb)">Free Public Nodes</span></td>' +
            '<td>Always public-first + Multicall3 batching; quiet backoff 1s → ' + esc(f.QUIET_POLL_MS || '4000') + ' ms</td>' +
            '<td class="num">' + esc(s.backgroundCallsToday) + '</td>' +
          '</tr>';
      }

      document.getElementById('breakerDirMeta').textContent = tel.stateDir
        ? 'Reading ' + tel.stateDir + ' (remote Railway halts are cleared via Telegram /resume)'
        : 'No local CB_STATE_DIR detected (remote Railway halts are cleared via Telegram /resume)';

      document.getElementById('breakerTableBody').innerHTML = tel.breakers.map((b) => {
        const statusHtml = b.latched
          ? '<span class="state-err">Halted</span> · <span class="mono" style="font-size:12px">' + esc(b.latched) + '</span>'
          : b.present
            ? '<span class="state-ok">Active</span> · <span style="color:var(--muted)">' + esc(b.day) + '</span>'
            : '<span style="color:var(--muted)">No local file</span>';
        const actionHtml = b.latched
          ? '<button class="btn btn-danger" style="min-height:32px;padding:4px 12px" data-reset-breaker="' + esc(b.chain) + '">Reset</button>'
          : '<span style="color:var(--dim)">—</span>';
        return '<tr>' +
          '<td class="' + (b.chain === 'base' ? 'chain-base' : b.chain === 'arbitrum' ? 'chain-arb' : '') + '">' + esc(b.chain) + '</td>' +
          '<td>' + statusHtml + '</td>' +
          '<td class="num">' + esc(fmtUsd(b.gasUsd)) + '</td>' +
          '<td class="num">' + esc(fmtUsd(b.pnlUsd)) + '</td>' +
          '<td class="num">' + esc(b.lostRaces) + '</td>' +
          '<td class="num">' + esc(b.faults) + '</td>' +
          '<td class="num">' + actionHtml + '</td>' +
        '</tr>';
      }).join('');

      document.getElementById('breakerTableBody').querySelectorAll('[data-reset-breaker]').forEach((btn) => {
        btn.addEventListener('click', () => resetBreaker(btn.dataset.resetBreaker));
      });
    }

    async function resetBreaker(chain) {
      const res = await fetch('/api/breaker/reset', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chain }),
      });
      const data = await res.json();
      if (!res.ok) {
        notify(data.error || 'Could not reset breaker');
        return;
      }
      notify('Reset ' + chain + ' circuit breaker');
      await loadAll();
    }

    // ---- TRADE LEDGER ----
    function renderLedgerControls() {
      const sel = document.getElementById('ledgerDateSelect');
      const hrs = document.getElementById('ledgerHoursSelect');
      const dates = state.telemetry?.ledger?.availableDates || [];
      const cur = state.telemetry?.ledger?.date || new Date().toISOString().slice(0, 10);
      const list = dates.length ? dates : [cur];
      sel.innerHTML = list.map((d) => '<option value="' + esc(d) + '"' + (d === cur ? ' selected' : '') + '>' + esc(d) + ' UTC</option>').join('');
      if (state.ledgerSource === 'onchain') {
        sel.style.display = 'none';
        hrs.style.display = '';
        hrs.value = String(state.ledgerHours);
      } else {
        hrs.style.display = 'none';
        sel.style.display = '';
      }
      syncSeg('ledgerSourceSeg', 'source', state.ledgerSource === 'onchain' ? 'onchain' : 'local');
    }

    function rowOutcomeKind(r) {
      if (r.status === 'dry-run') return 'dry-run';
      if (r.outcome === 'won' || r.outcome === 'missed' || r.outcome === 'reverted') return r.outcome;
      if (r.status === 'included') {
        if (!r.revert) return 'won';
        const rev = String(r.revert || '').toLowerCase();
        if (/gapgone|insufficientprofit|repaymentshortfall|expired|lost-race|lostrace|partialfill|insufficientoutput|statechanged/.test(rev)) return 'missed';
        return 'reverted';
      }
      return 'other';
    }

    function filteredLedgerRows() {
      const q = state.ledgerQuery.trim().toLowerCase();
      return state.ledgerRows.filter((r) => {
        if (state.ledgerChain !== 'all' && (r.chain || '').toLowerCase() !== state.ledgerChain) return false;
        const kind = rowOutcomeKind(r);
        if (state.ledgerStatus === 'won' && kind !== 'won') return false;
        if (state.ledgerStatus === 'missed' && kind !== 'missed') return false;
        if (state.ledgerStatus === 'reverted' && kind !== 'reverted') return false;
        if (state.ledgerStatus === 'dry-run' && kind !== 'dry-run') return false;
        if (q) {
          const tb = r.takenBy || {};
          const hay = [
            r.route, r.tx, r.revert, r.revertDetail, r.reason, r.chain, r.strategy,
            tb.operator, tb.contract, tb.contractLabel, tb.mechanism, tb.howSummary, tb.txHash,
          ].join(' ').toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
    }

    function median(arr) {
      const nums = arr.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
      if (!nums.length) return null;
      return Math.round(nums[Math.floor(nums.length / 2)]);
    }

    function shortAddr(a) {
      return a && a.length > 12 ? a.slice(0, 6) + '…' + a.slice(-4) : (a || '—');
    }

    function renderLedger() {
      const isOc = state.ledgerSource === 'onchain';
      const oc = state.ledgerOnchainData;
      const rows = filteredLedgerRows();
      let sent = 0, wins = 0, missed = 0, reverted = 0, gross = 0, net = 0, gas = 0;
      const pickLand = [], assess = [], gasArr = [];
      const takerMap = new Map();
      for (const r of rows) {
        const kind = rowOutcomeKind(r);
        if (r.status === 'included') {
          sent++;
          const g = Number(r.grossUsd) || 0;
          const n = Number(r.netUsd) || 0;
          gross += g;
          net += n;
          gas += r.gasUsd !== undefined ? (Number(r.gasUsd) || 0) : (g - n);
          if (kind === 'won') wins++;
          else if (kind === 'missed') missed++;
          else if (kind === 'reverted') reverted++;
          if (r.takenBy && r.takenBy.operator) {
            const tk = r.takenBy.operator.toLowerCase();
            const prev = takerMap.get(tk);
            if (prev) prev.count++;
            else takerMap.set(tk, { operator: r.takenBy.operator, label: r.takenBy.contractLabel, url: r.takenBy.explorerOperatorUrl, count: 1 });
          }
        }
        if (r.pickToLandedMs) pickLand.push(Number(r.pickToLandedMs));
        if (r.assessMs) assess.push(Number(r.assessMs));
        if (r.gasUsed) gasArr.push(Number(r.gasUsed));
      }
      const wr = sent ? ((wins / sent) * 100).toFixed(1) + '%' : '—';
      const medLand = median(pickLand);
      const medAssess = median(assess);
      const medGas = median(gasArr);
      const topTaker = [...takerMap.values()].sort((a, b) => b.count - a.count)[0] || null;

      if (isOc) {
        const totalTx = oc?.summary?.lifetimeTxCount ?? '—';
        const takerKpi = topTaker
          ? '<div class="kpi"><div class="kpi-label">Top Gap Taker</div><div class="kpi-value" style="font-size:18px"><a class="link" href="' + esc(topTaker.url) + '" target="_blank" rel="noopener noreferrer">' + esc(shortAddr(topTaker.operator)) + '</a></div><div class="kpi-sub">' + esc(topTaker.count) + ' taken · ' + esc(topTaker.label) + '</div></div>'
          : '<div class="kpi"><div class="kpi-label">Median Gas Used</div><div class="kpi-value">' + (medGas !== null ? esc(medGas.toLocaleString('en-US')) : '—') + '</div><div class="kpi-sub">From on-chain receipts</div></div>';

        document.getElementById('ledgerKpis').innerHTML =
          '<div class="kpi"><div class="kpi-label">On-Chain Attempts (' + esc(state.ledgerHours) + 'h)</div><div class="kpi-value">' + esc(rows.length) + '</div><div class="kpi-sub">' + esc(wins) + ' won · ' + esc(missed) + ' missed · ' + esc(reverted) + ' reverted</div></div>' +
          '<div class="kpi"><div class="kpi-label">Win Rate</div><div class="kpi-value">' + esc(wr) + '</div><div class="kpi-sub">' + esc(wins) + ' / ' + esc(sent) + ' · ' + esc(totalTx) + ' lifetime txs</div></div>' +
          '<div class="kpi"><div class="kpi-label">Net PnL (Incl. Miss Gas)</div><div class="kpi-value ' + (net < 0 ? 'state-err' : net > 0 ? 'state-ok' : '') + '">' + esc(fmtUsd(net)) + '</div><div class="kpi-sub">Gross ' + esc(fmtUsd(gross)) + ' · Gas ' + esc(fmtUsd(gas)) + '</div></div>' +
          takerKpi;

        const errParts = Object.entries(oc?.errors || {}).map(([ch, msg]) => ch + ': ' + msg);
        const noteEl = document.getElementById('ledgerSourceNote');
        if (errParts.length) {
          noteEl.textContent = 'Partial RPC issue — ' + errParts.join(' · ');
        } else if (oc) {
          noteEl.textContent = 'Synced ' + (oc.byChain?.arbitrum ? 'Arb #' + Number(oc.byChain.arbitrum.latestBlock).toLocaleString('en-US') : '') +
            (oc.byChain?.arbitrum && oc.byChain?.base ? ' · ' : '') +
            (oc.byChain?.base ? 'Base #' + Number(oc.byChain.base.latestBlock).toLocaleString('en-US') : '') +
            ' · Showing recent on-chain wins, misses & reverts (up to 20 newest attempts/chain) with prior pool-taker attribution.';
        } else {
          noteEl.textContent = state.ledgerOnchainLoading ? 'Scanning Arbitrum & Base nonces, revert causes, and who took each missed gap…' : '';
        }
      } else {
        document.getElementById('ledgerSourceNote').textContent = '';
        document.getElementById('ledgerKpis').innerHTML =
          '<div class="kpi"><div class="kpi-label">Filtered Rows</div><div class="kpi-value">' + esc(rows.length) + '</div><div class="kpi-sub">Source: ' + esc(state.ledgerSource) + '</div></div>' +
          '<div class="kpi"><div class="kpi-label">Win Rate</div><div class="kpi-value">' + esc(wr) + '</div><div class="kpi-sub">' + esc(wins) + ' won · ' + esc(missed) + ' missed · ' + esc(reverted) + ' rev</div></div>' +
          '<div class="kpi"><div class="kpi-label">Net PnL</div><div class="kpi-value ' + (net < 0 ? 'state-err' : net > 0 ? 'state-ok' : '') + '">' + esc(fmtUsd(net)) + '</div><div class="kpi-sub">Gross ' + esc(fmtUsd(gross)) + ' · Gas ' + esc(fmtUsd(gas)) + '</div></div>' +
          '<div class="kpi"><div class="kpi-label">Median Pick-to-Land</div><div class="kpi-value">' + (medLand !== null ? esc(medLand) + ' ms' : '—') + '</div><div class="kpi-sub">Assess median ' + (medAssess !== null ? esc(medAssess) + ' ms' : '—') + '</div></div>';
      }

      const wrap = document.getElementById('ledgerTableWrap');
      if (!rows.length) {
        if (isOc && state.ledgerOnchainLoading) {
          wrap.innerHTML = '<div class="empty"><strong>Scanning Arbitrum &amp; Base on-chain…</strong><p>Locating recent wallet nonces, replaying reverts, and matching prior pool swaps to see who took each missed gap.</p></div>';
          return;
        }
        const emptyTitle = isOc
          ? 'No ' + (state.ledgerStatus === 'all' ? 'on-chain attempts' : state.ledgerStatus + ' trades') + ' in the last ' + esc(state.ledgerHours) + 'h'
          : 'No ledger trades for this filter';
        const emptyBody = isOc
          ? 'Try expanding the lookback window to 72h or 7d, switching status filter to All, or importing a Railway CSV.'
          : 'Point LEDGER_DIR or CB_STATE_DIR at your local trade CSVs, or import a trades-YYYY-MM-DD.csv file downloaded from Railway to inspect PnL and latency right here.';
        wrap.innerHTML =
          '<div class="empty">' +
            '<strong>' + emptyTitle + '</strong>' +
            '<p>' + emptyBody + '</p>' +
            '<div style="display:flex;gap:8px;justify-content:center;flex-wrap:wrap">' +
              (isOc ? '<button class="btn btn-secondary" id="emptyTry7dBtn">Scan Last 7d</button>' : '') +
              '<button class="btn btn-primary" id="emptyImportBtn">Import Railway CSV</button>' +
            '</div>' +
          '</div>';
        document.getElementById('emptyImportBtn').addEventListener('click', () => document.getElementById('csvUpload').click());
        const try7d = document.getElementById('emptyTry7dBtn');
        if (try7d) {
          try7d.addEventListener('click', () => {
            state.ledgerHours = 168;
            renderLedgerControls();
            loadOnchainTrades(true);
          });
        }
        return;
      }

      if (isOc) {
        wrap.innerHTML =
          '<table><thead><tr>' +
            '<th>Time (UTC)</th><th>Chain</th><th>Outcome</th><th>Route</th><th class="num">Net USD</th><th>Taken By (Who)</th><th>How (Method &amp; Timing)</th><th>Tx</th>' +
          '</tr></thead><tbody>' +
          rows.slice().reverse().slice(0, 200).map((r) => {
            const kind = rowOutcomeKind(r);
            const outcomeHtml = kind === 'won'
              ? '<span class="state-ok">Won</span>'
              : kind === 'missed'
                ? '<span class="state-warn">Missed</span>' + (r.revert ? '<div class="mono" style="font-size:11px;color:var(--muted)">' + esc(r.revert) + '</div>' : '')
                : '<span class="state-err">Reverted</span>' + (r.revert ? '<div class="mono" style="font-size:11px;color:var(--muted)">' + esc(r.revert) + '</div>' : '');

            const tb = r.takenBy;
            let whoHtml = '<span style="color:var(--dim)">—</span>';
            let howHtml = '<span style="color:var(--dim)">—</span>';
            if (kind === 'won') {
              whoHtml = '<span class="state-ok">You (Arbitron)</span>';
              howHtml = '<span class="mono" style="font-size:11px;color:var(--muted)">' + esc(r.flashSource || 'FLASH') + ' · ' + (r.gasGwei !== undefined ? esc(Number(r.gasGwei).toFixed(3)) + ' gwei' : '') + '</span>';
            } else if (tb) {
              const kindBadge = tb.kind === 'rival-arb'
                ? '<span class="state-warn" style="font-size:11px">Rival Arb</span>'
                : tb.kind === 'self-arb'
                  ? '<span class="state-ok" style="font-size:11px">Self</span>'
                  : '<span style="color:var(--muted);font-size:11px">Order Flow</span>';
              whoHtml =
                '<div><a class="link mono" style="font-size:12px" href="' + esc(tb.explorerOperatorUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(shortAddr(tb.operator)) + '</a> ' + kindBadge + '</div>' +
                '<div style="font-size:11px;color:var(--muted)">' + esc(tb.contractLabel) + '</div>';
              howHtml =
                '<div style="font-size:12px;color:var(--text)">' + esc(tb.mechanism) + '</div>' +
                '<div class="mono" style="font-size:11px;color:var(--muted)">' + esc(tb.timingDelta) + ' · ' + esc(tb.gasComparison) +
                ' · <a class="link" href="' + esc(tb.explorerTxUrl) + '" target="_blank" rel="noopener noreferrer">Winner tx ↗</a></div>';
            } else {
              whoHtml = '<span style="color:var(--muted);font-size:12px">No prior pool swap</span>';
              howHtml = '<div style="font-size:11px;color:var(--muted)">' + esc(r.revertDetail || 'Gap gone or state changed before inclusion') + '</div>';
            }

            const txCell = r.tx
              ? '<button class="btn btn-secondary" style="min-height:28px;padding:2px 8px;font-family:var(--mono);font-size:11px" data-inspect-chain="' + esc(r.chain) + '" data-inspect-tx="' + esc(r.tx) + '">' + esc(shortHash(r.tx)) + '</button>'
              : '—';
            const netSub = kind === 'won'
              ? 'Gross ' + fmtUsd(r.grossUsd)
              : 'Gas ' + fmtUsd(-(Number(r.gasUsd) || 0));

            return '<tr>' +
              '<td class="mono" style="white-space:nowrap">' + esc((r.time || '').slice(5, 19).replace('T', ' ') || (r.block ? '#' + r.block : '—')) + '</td>' +
              '<td class="' + (r.chain === 'base' ? 'chain-base' : r.chain === 'arbitrum' ? 'chain-arb' : '') + '">' + esc(r.chain || '—') + '</td>' +
              '<td>' + outcomeHtml + '</td>' +
              '<td class="mono" style="font-size:12px">' + esc(r.route || '—') + (r.flashSource && r.flashSource !== 'NONE' ? '<div style="font-size:11px;color:var(--dim)">' + esc(r.flashSource) + '</div>' : '') + '</td>' +
              '<td class="num"><div class="' + (Number(r.netUsd) < 0 ? 'state-err' : Number(r.netUsd) > 0 ? 'state-ok' : '') + '">' + esc(fmtUsd(r.netUsd)) + '</div><div style="font-size:11px;color:var(--dim)">' + esc(netSub) + '</div></td>' +
              '<td>' + whoHtml + '</td>' +
              '<td style="max-width:340px">' + howHtml + '</td>' +
              '<td>' + txCell + '</td>' +
            '</tr>';
          }).join('') +
          '</tbody></table>';
      } else {
        wrap.innerHTML =
          '<table><thead><tr>' +
            '<th>Time (UTC)</th><th>Chain</th><th>Outcome</th><th>Route</th><th class="num">Size</th><th class="num">Net USD</th><th class="num">Gas</th><th class="num">Assess</th><th>Tx</th>' +
          '</tr></thead><tbody>' +
          rows.slice().reverse().slice(0, 200).map((r) => {
            const kind = rowOutcomeKind(r);
            const outcome = kind === 'dry-run'
              ? '<span style="color:var(--muted)">Dry Run</span>'
              : kind === 'missed'
                ? '<span class="state-warn">Missed · ' + esc(r.revert) + '</span>'
                : kind === 'reverted'
                  ? '<span class="state-err">' + esc(r.revert || 'Reverted') + '</span>'
                  : '<span class="state-ok">Won</span>';
            const txCell = r.tx
              ? '<button class="btn btn-secondary" style="min-height:28px;padding:2px 8px;font-family:var(--mono);font-size:11px" data-inspect-chain="' + esc(r.chain) + '" data-inspect-tx="' + esc(r.tx) + '">' + esc(shortHash(r.tx)) + '</button>'
              : '—';
            return '<tr>' +
              '<td class="mono">' + esc((r.time || '').slice(5, 19).replace('T', ' ') || (r.block ? '#' + r.block : '—')) + '</td>' +
              '<td class="' + (r.chain === 'base' ? 'chain-base' : r.chain === 'arbitrum' ? 'chain-arb' : '') + '">' + esc(r.chain || '—') + '</td>' +
              '<td>' + outcome + '</td>' +
              '<td class="mono" style="font-size:12px">' + esc(r.route || '—') + '</td>' +
              '<td class="num">' + (r.amountUsd ? esc(fmtUsd(r.amountUsd)) : '—') + '</td>' +
              '<td class="num ' + (Number(r.netUsd) < 0 ? 'state-err' : Number(r.netUsd) > 0 ? 'state-ok' : '') + '">' + esc(fmtUsd(r.netUsd)) + '</td>' +
              '<td class="num">' + (r.gasUsed ? esc(Number(r.gasUsed).toLocaleString('en-US')) : '—') + '</td>' +
              '<td class="num">' + (r.assessMs ? esc(r.assessMs) + ' ms' : '—') + '</td>' +
              '<td>' + txCell + '</td>' +
            '</tr>';
          }).join('') +
          '</tbody></table>';
      }

      wrap.querySelectorAll('[data-inspect-tx]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.inspectChain = btn.dataset.inspectChain === 'base' ? 'base' : 'arbitrum';
          syncSeg('inspectChainSeg', 'chain', state.inspectChain);
          document.getElementById('inspectHashInput').value = btn.dataset.inspectTx;
          setView('inspector');
          inspectTx();
        });
      });
    }

    function parseCsvClient(text) {
      const rows = [];
      let row = [], cur = '', q = false;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (q) {
          if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; }
          else if (ch === '"') q = false;
          else cur += ch;
        } else if (ch === '"') q = true;
        else if (ch === ',') { row.push(cur); cur = ''; }
        else if (ch === '\\n') { row.push(cur.replace(/\\r$/, '')); rows.push(row); row = []; cur = ''; }
        else cur += ch;
      }
      if (cur || row.length) { row.push(cur.replace(/\\r$/, '')); rows.push(row); }
      const [head, ...body] = rows;
      if (!head) return [];
      return body.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), r[i]])));
    }

    document.getElementById('importCsvBtn').addEventListener('click', () => document.getElementById('csvUpload').click());
    document.getElementById('csvUpload').addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      state.ledgerRows = parseCsvClient(text);
      state.ledgerSource = file.name;
      renderLedger();
      notify('Loaded ' + state.ledgerRows.length + ' rows from ' + file.name);
      e.target.value = '';
    });

    document.getElementById('exportCsvBtn').addEventListener('click', () => {
      const rows = filteredLedgerRows();
      if (!rows.length) { notify('No rows to export'); return; }
      const flat = rows.map((r) => {
        const tb = r.takenBy || null;
        const out = { ...r };
        delete out.takenBy;
        if (tb) {
          out.takenByOperator = tb.operator;
          out.takenByContract = tb.contractLabel;
          out.takenByKind = tb.kind;
          out.takenByTx = tb.txHash;
          out.takenByHow = tb.howSummary;
        } else {
          out.takenByOperator = '';
          out.takenByContract = '';
          out.takenByKind = '';
          out.takenByTx = '';
          out.takenByHow = '';
        }
        return out;
      });
      const cols = Object.keys(flat[0]);
      const lines = [cols.join(','), ...flat.map((r) => cols.map((c) => '"' + String(r[c] ?? '').replace(/"/g, '""') + '"').join(','))];
      const blob = new Blob([lines.join('\\n')], { type: 'text/csv;charset=utf-8' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'arbitron-ledger-filtered.csv';
      a.click();
      URL.revokeObjectURL(a.href);
    });

    document.getElementById('ledgerDateSelect').addEventListener('change', (e) => {
      state.ledgerSource = 'local';
      loadAll(e.target.value);
    });
    document.getElementById('ledgerHoursSelect').addEventListener('change', (e) => {
      state.ledgerHours = Number(e.target.value) || 24;
      loadOnchainTrades(false);
    });
    document.getElementById('syncLedgerChainBtn').addEventListener('click', () => {
      state.ledgerSource = 'onchain';
      renderLedgerControls();
      loadOnchainTrades(true);
    });
    document.getElementById('ledgerSearch').addEventListener('input', (e) => {
      state.ledgerQuery = e.target.value;
      renderLedger();
    });

    // ---- RPC PROBE ----
    async function runProbe() {
      setView('probe');
      const btns = [document.getElementById('topProbeBtn'), document.getElementById('runProbeBtn')];
      btns.forEach((b) => { b.disabled = true; b.textContent = 'Probing…'; });
      document.getElementById('probeTableBody').innerHTML =
        '<tr><td colspan="5" style="color:var(--muted);padding:20px 14px">Measuring live RTT across free Arbitrum &amp; Base RPCs and Arbitrum sequencer feed…</td></tr>';
      try {
        const res = await fetch('/api/probe', { method: 'POST' });
        const { results } = await res.json();
        state.probeResults = results;
        renderProbe();
      } catch (e) {
        document.getElementById('probeTableBody').innerHTML =
          '<tr><td colspan="5" class="state-err">' + esc(e.message) + '</td></tr>';
      } finally {
        document.getElementById('topProbeBtn').disabled = false;
        document.getElementById('topProbeBtn').textContent = 'Probe Free RPCs';
        document.getElementById('runProbeBtn').disabled = false;
        document.getElementById('runProbeBtn').textContent = 'Run Live Probe';
      }
    }

    function renderProbe() {
      const results = [...(state.probeResults || [])];
      results.sort((a, b) => (a.chain === b.chain ? (a.ok === b.ok ? a.ms - b.ms : a.ok ? -1 : 1) : a.chain.localeCompare(b.chain)));
      const maxMs = Math.max(400, ...results.map((r) => r.ms));

      document.getElementById('probeTableBody').innerHTML = results.map((r) => {
        const pct = Math.min(100, Math.max(4, Math.round((r.ms / maxMs) * 100)));
        const barCls = !r.ok ? 'fail' : r.ms < 120 ? 'fast' : r.ms > 300 ? 'slow' : '';
        return '<tr>' +
          '<td class="' + (r.chain === 'base' ? 'chain-base' : 'chain-arb') + '">' + esc(r.chain) + '</td>' +
          '<td><div>' + esc(r.label) + '</div><div class="mono" style="font-size:11px;color:var(--dim)">' + esc(r.url) + '</div></td>' +
          '<td><span class="' + (r.ok ? 'state-ok' : 'state-err') + '">' + (r.ok ? 'Reachable' : 'Failed') + '</span></td>' +
          '<td class="mono"><span class="bar-track"><span class="bar-fill ' + barCls + '" style="width:' + pct + '%"></span></span>' + esc(r.ms) + ' ms</td>' +
          '<td class="mono" style="font-size:12px">' + esc(r.detail) + '</td>' +
        '</tr>';
      }).join('');

      const arbHttp = results.filter((r) => r.chain === 'arbitrum' && r.kind === 'http' && r.ok).map((r) => r.url);
      const baseHttp = results.filter((r) => r.chain === 'base' && r.kind === 'http' && r.ok).map((r) => r.url);
      const lines = [];
      if (arbHttp.length) lines.push('ARBITRUM_HTTP_RPC_URLS=' + arbHttp.join(','));
      if (baseHttp.length) lines.push('BASE_HTTP_RPC_URLS=' + baseHttp.join(','));
      if (lines.length) {
        document.getElementById('probeOrderSection').style.display = 'block';
        document.getElementById('probeRankedEnv').textContent = lines.join('\\n');
      }
    }

    document.getElementById('topProbeBtn').addEventListener('click', runProbe);
    document.getElementById('runProbeBtn').addEventListener('click', runProbe);
    document.getElementById('emptyProbeBtn').addEventListener('click', runProbe);
    document.getElementById('copyRankedBtn').addEventListener('click', async () => {
      await navigator.clipboard.writeText(document.getElementById('probeRankedEnv').textContent);
      notify('Copied fastest-first RPC order');
    });

    // ---- TX INSPECTOR ----
    async function inspectTx() {
      const hash = document.getElementById('inspectHashInput').value.trim();
      const area = document.getElementById('inspectResultArea');
      if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
        notify('Enter a valid 64-hex transaction hash');
        return;
      }
      const btn = document.getElementById('inspectBtn');
      btn.disabled = true;
      btn.textContent = 'Inspecting…';
      area.innerHTML = '<div class="panel" style="color:var(--muted)">Fetching on-chain receipt, decoding UnifiedExecutor calldata, and checking revert cause…</div>';
      try {
        const res = await fetch('/api/inspect-tx', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chain: state.inspectChain, hash }),
        });
        const d = await res.json();
        if (!res.ok) throw new Error(d.error || 'Inspection failed');

        const outcomeCls = d.status === 'success' ? 'state-ok' : d.revertClass?.kind === 'lost-race' ? 'state-warn' : 'state-err';
        const outcomeLabel = d.status === 'success'
          ? 'Succeeded'
          : d.revertClass
            ? 'Reverted · ' + d.revertClass.kind
            : 'Reverted';

        let html =
          '<div class="kv-grid">' +
            '<div class="kv-item"><div class="k">Status &amp; Classification</div><div class="v ' + outcomeCls + '">' + esc(outcomeLabel) + '</div></div>' +
            '<div class="kv-item"><div class="k">Block</div><div class="v">#' + esc(d.blockNumber) + '</div></div>' +
            '<div class="kv-item"><div class="k">Total Gas / L2 Exec Gas</div><div class="v">' + esc(Number(d.gasUsed).toLocaleString('en-US')) + ' / ' + esc(Number(d.l2GasUsed).toLocaleString('en-US')) + '</div></div>' +
            '<div class="kv-item"><div class="k">L1 Gas Component</div><div class="v">' + (d.gasUsedForL1 !== null ? esc(Number(d.gasUsedForL1).toLocaleString('en-US')) : 'n/a') + '</div></div>' +
            '<div class="kv-item"><div class="k">Total Cost (ETH)</div><div class="v">' + esc(d.costEth) + ' ETH</div></div>' +
            '<div class="kv-item"><div class="k">Explorer</div><div class="v"><a class="link" href="' + esc(d.explorerUrl) + '" target="_blank" rel="noopener noreferrer">Open Tx</a></div></div>' +
          '</div>';

        if (d.revertClass) {
          html += '<div class="panel" style="margin-bottom:16px"><strong>Revert Analysis:</strong> <span class="mono">' + esc(d.revertClass.why) + '</span></div>';
        }

        if (d.takenBy) {
          const tb = d.takenBy;
          html +=
            '<div class="panel" style="margin-bottom:16px">' +
              '<div class="section-head" style="margin-bottom:12px"><h2>Who Took This Gap &amp; How</h2>' +
              '<span class="' + (tb.kind === 'rival-arb' ? 'state-warn' : 'mono') + '">' + esc(tb.kind === 'rival-arb' ? 'Rival Atomic Arb' : tb.kind === 'self-arb' ? 'Self' : 'Order Flow / Swap') + '</span></div>' +
              '<div class="kv-grid" style="margin-bottom:0">' +
                '<div class="kv-item"><div class="k">Operator (Who)</div><div class="v"><a class="link" href="' + esc(tb.explorerOperatorUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(shortAddr(tb.operator)) + '</a></div></div>' +
                '<div class="kv-item"><div class="k">Bot / Router Contract</div><div class="v">' + esc(tb.contractLabel) + '</div></div>' +
                '<div class="kv-item"><div class="k">Execution Method</div><div class="v" style="font-size:13px">' + esc(tb.mechanism) + '</div></div>' +
                '<div class="kv-item"><div class="k">Timing Advantage</div><div class="v" style="font-size:13px">' + esc(tb.timingDelta) + '</div></div>' +
                '<div class="kv-item"><div class="k">Gas Comparison</div><div class="v" style="font-size:13px">' + esc(tb.gasComparison) + '</div></div>' +
                '<div class="kv-item"><div class="k">Winning Tx</div><div class="v"><a class="link" href="' + esc(tb.explorerTxUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(shortHash(tb.txHash)) + ' ↗</a></div></div>' +
              '</div>' +
            '</div>';
        }

        if (d.plan) {
          html +=
            '<div class="section-head"><h2>Decoded Arbitron Plan</h2>' +
            '<div class="meta-line"><span>Strategy: ' + esc(d.plan.strategy) + '</span><span>·</span><span>Flash: ' + esc(d.plan.flashSource) + ' (' + esc(d.plan.flashTokenSymbol) + ' ' + esc(d.plan.flashAmountFormatted) + ')</span><span>·</span><span>Price Checks: ' + esc(d.plan.checksCount) + '</span></div></div>' +
            '<div class="table-wrap"><table><thead><tr><th>Hop</th><th>Venue</th><th>Token In</th><th>Token Out</th><th>Pool</th></tr></thead><tbody>' +
            d.plan.hops.map((h, i) =>
              '<tr><td class="mono">' + (i + 1) + '</td><td class="mono">' + esc(h.venue) + '</td><td>' + esc(h.tokenInSymbol) + '</td><td>' + esc(h.tokenOutSymbol) + '</td><td class="mono">' + esc(h.pool) + '</td></tr>'
            ).join('') +
            '</tbody></table></div>';
        } else {
          html += '<div class="panel" style="color:var(--muted)">Calldata is not an Arbitron <code>execute(uint8,bytes)</code> plan (to: <span class="mono">' + esc(d.to) + '</span>).</div>';
        }
        area.innerHTML = html;
      } catch (e) {
        area.innerHTML = '<div class="panel state-err">' + esc(e.message) + '</div>';
      } finally {
        btn.disabled = false;
        btn.textContent = 'Inspect Transaction';
      }
    }

    document.getElementById('inspectBtn').addEventListener('click', inspectTx);
    document.getElementById('inspectHashInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') inspectTx(); });
    document.getElementById('sampleTxBtn').addEventListener('click', () => {
      state.inspectChain = 'arbitrum';
      syncSeg('inspectChainSeg', 'chain', 'arbitrum');
      document.getElementById('inspectHashInput').value = '0x1e096174c4e6f33f356ac82caf7d2b4d8c00441191d30e24d98809ebfe2de874';
      inspectTx();
    });

    // ---- CONFIG BUILDER & TOKEN REGISTRY ----
    function renderBuilder() {
      const chain = state.builderChain;
      const isArb = chain === 'arbitrum';
      const optFeed = document.getElementById('optFeed').checked;
      const optLocal = document.getElementById('optLocalOnly').checked;
      const optFast = document.getElementById('optFastSend').checked;
      const optBlock = document.getElementById('optFastBlock').checked;
      const optUnchecked = document.getElementById('optFastUnchecked').checked;
      const optNoRaceWs = document.getElementById('optRaceStream').checked;
      const minProfit = document.getElementById('optMinProfit').value || '0.10';

      document.getElementById('optFeed').disabled = !isArb;
      document.getElementById('optLocalOnly').disabled = !isArb;

      const lines = ['ENABLED_CHAINS=' + chain];
      if (isArb) {
        lines.push('ARBITRUM_HTTP_RPC_URLS=https://arb1.arbitrum.io/rpc,https://arbitrum-one-rpc.publicnode.com,https://1rpc.io/arb,https://arbitrum.drpc.org');
        lines.push('ARBITRUM_WS_RPC_URLS=wss://arbitrum-one-rpc.publicnode.com,wss://arbitrum.drpc.org');
        if (optFeed) {
          lines.push('ARBITRUM_SEQUENCER_FEED_URL=wss://arb1-feed.arbitrum.io/feed');
          lines.push('ARBITRUM_FEED_TRADING=true');
          lines.push('FEED_LOCAL_ONLY=' + (optLocal ? 'true' : 'false'));
        }
      } else {
        lines.push('BASE_HTTP_RPC_URLS=https://mainnet.base.org,https://base-rpc.publicnode.com,https://1rpc.io/base,https://base.drpc.org');
        lines.push('BASE_WS_RPC_URLS=wss://base-rpc.publicnode.com,wss://base.drpc.org');
      }
      lines.push('FEED_FAST_SEND=' + (optFast ? 'true' : 'false'));
      lines.push('FAST_SEND_BLOCK=' + (optBlock ? 'true' : 'false'));
      lines.push('FAST_SEND_ALLOW_UNCHECKED=' + (optUnchecked ? 'true' : 'false'));
      lines.push('FEED_FAST_MAX_REVERT_USD_PER_DAY=0.50');
      lines.push('MIN_PROFIT_USD=' + minProfit);
      lines.push('RACE_SWAP_STREAM=' + (optNoRaceWs ? 'false' : 'true'));
      lines.push('QUIET_POLL_MS=4000');
      lines.push('RPC_MONTHLY_CU_LIMIT=30000000');
      lines.push('RPC_BUDGET_UTILIZATION=0.95');
      lines.push('RPC_FAILOVER_THRESHOLD=2');
      lines.push('RPC_FAILOVER_COOLDOWN_MS=60000');
      lines.push('RPC_BUDGET_LOG_MS=60000');
      document.getElementById('builderOutput').textContent = lines.join('\\n');
    }

    ['optFeed', 'optLocalOnly', 'optFastSend', 'optFastBlock', 'optFastUnchecked', 'optRaceStream', 'optMinProfit'].forEach((id) => {
      document.getElementById(id).addEventListener('change', renderBuilder);
      document.getElementById(id).addEventListener('input', renderBuilder);
    });
    document.getElementById('copyBuilderBtn').addEventListener('click', async () => {
      await navigator.clipboard.writeText(document.getElementById('builderOutput').textContent);
      notify('Copied zero-cost environment variables');
    });

    function renderTokens() {
      const ov = state.overview;
      if (!ov) return;
      const list = ov.tokenLists[state.registryChain] || [];
      const q = state.tokenQuery.trim().toLowerCase();
      const filtered = q
        ? list.filter((t) => t.symbol.toLowerCase().includes(q) || t.address.toLowerCase().includes(q) || t.class.toLowerCase().includes(q))
        : list;

      document.getElementById('tokenTableBody').innerHTML = filtered.map((t) =>
        '<tr>' +
          '<td><strong>' + esc(t.symbol) + '</strong></td>' +
          '<td>' + (t.hub ? '<span class="state-ok">Hub (2/3/4-hop)</span>' : '<span style="color:var(--arb)">2-Hop Enabled</span>') + '</td>' +
          '<td class="mono">' + esc(t.class) + '</td>' +
          '<td class="num">' + esc(t.decimals) + '</td>' +
          '<td class="num">$' + esc(t.maxTradeUsd.toLocaleString('en-US')) + '</td>' +
          '<td class="mono" style="font-size:12px">' + esc(t.address) + '</td>' +
        '</tr>'
      ).join('');
    }

    document.getElementById('tokenSearch').addEventListener('input', (e) => {
      state.tokenQuery = e.target.value;
      renderTokens();
    });

    // ---- SEGMENTED CONTROL WIRING ----
    function syncSeg(id, attr, val) {
      document.querySelectorAll('#' + id + ' button').forEach((b) => b.classList.toggle('active', b.dataset[attr] === val));
    }
    function wireSeg(id, attr, onChange) {
      document.querySelectorAll('#' + id + ' button').forEach((b) => {
        b.addEventListener('click', () => {
          syncSeg(id, attr, b.dataset[attr]);
          onChange(b.dataset[attr]);
        });
      });
    }
    wireSeg('ledgerChainSeg', 'chain', (v) => { state.ledgerChain = v; renderLedger(); });
    wireSeg('ledgerStatusSeg', 'status', (v) => { state.ledgerStatus = v; renderLedger(); });
    wireSeg('inspectChainSeg', 'chain', (v) => { state.inspectChain = v; });
    wireSeg('builderChainSeg', 'chain', (v) => { state.builderChain = v; renderBuilder(); });
    wireSeg('registryChainSeg', 'chain', (v) => { state.registryChain = v; renderTokens(); });

    // ---- LIVE ON-CHAIN & RIVALS ----
    function shortAddr(a) {
      return a && a.length > 12 ? a.slice(0, 6) + '…' + a.slice(-4) : (a || '—');
    }
    function fmtTime(iso) {
      if (!iso) return '—';
      return iso.slice(5, 10) + ' ' + iso.slice(11, 19);
    }
    function fmtGwei(g) {
      const n = Number(g) || 0;
      return n < 0.1 ? n.toFixed(4) : n.toFixed(3);
    }

    function populateAddrInputsFromDefaults() {
      const dep = state.overview?.deployments?.[state.onchainChain];
      if (!dep) return;
      if (!state.onchainCustomAddrs.wallet) document.getElementById('ocWalletInput').value = dep.executionWallet;
      if (!state.onchainCustomAddrs.owner) document.getElementById('ocOwnerInput').value = dep.ownerWallet;
      if (!state.onchainCustomAddrs.executor) document.getElementById('ocExecutorInput').value = dep.currentExecutor;
    }

    function openTxInInspector(chain, txHash) {
      state.inspectChain = chain === 'base' ? 'base' : 'arbitrum';
      syncSeg('inspectChainSeg', 'chain', state.inspectChain);
      document.getElementById('inspectHashInput').value = txHash;
      setView('inspector');
      inspectTx();
    }

    async function loadOnchainAll(forceRefresh) {
      state.onchainLoading = true;
      const btn = document.getElementById('syncOnchainBtn');
      if (btn) { btn.disabled = true; btn.textContent = 'Syncing On-Chain…'; }
      document.getElementById('onchainErrorArea').innerHTML = '';

      const qsMe = new URLSearchParams({
        chain: state.onchainChain,
        hours: String(state.onchainHours),
      });
      const qsRivals = new URLSearchParams({
        chain: state.onchainChain,
        minutes: String(state.onchainMinutes),
      });
      if (state.onchainCustomAddrs.wallet) {
        qsMe.set('wallet', state.onchainCustomAddrs.wallet);
        qsRivals.set('wallet', state.onchainCustomAddrs.wallet);
      }
      if (state.onchainCustomAddrs.owner) qsMe.set('owner', state.onchainCustomAddrs.owner);
      if (state.onchainCustomAddrs.executor) {
        qsMe.set('executor', state.onchainCustomAddrs.executor);
        qsRivals.set('executor', state.onchainCustomAddrs.executor);
      }
      if (forceRefresh) {
        qsMe.set('refresh', '1');
        qsRivals.set('refresh', '1');
      }

      const errs = [];
      const [meRes, rivRes] = await Promise.allSettled([
        fetch('/api/onchain/me?' + qsMe.toString()).then(async (r) => {
          const j = await r.json();
          if (!r.ok) throw new Error(j.error || 'Failed to fetch Arbitron on-chain history');
          return j;
        }),
        fetch('/api/onchain/rivals?' + qsRivals.toString()).then(async (r) => {
          const j = await r.json();
          if (!r.ok) throw new Error(j.error || 'Failed to scan rival activity');
          return j;
        }),
      ]);

      if (meRes.status === 'fulfilled') {
        state.onchainMyData = meRes.value;
      } else {
        errs.push('My history: ' + (meRes.reason?.message || 'RPC error'));
      }
      if (rivRes.status === 'fulfilled') {
        state.onchainRivalsData = rivRes.value;
      } else {
        errs.push('Rivals scan: ' + (rivRes.reason?.message || 'RPC error'));
      }

      if (errs.length) {
        document.getElementById('onchainErrorArea').innerHTML =
          '<div class="panel state-err" style="margin-bottom:16px">' + esc(errs.join(' · ')) + '</div>';
      }

      state.onchainLoadedOnce = true;
      state.onchainLoading = false;
      if (btn) { btn.disabled = false; btn.textContent = 'Sync Live On-Chain'; }

      renderOverviewOnchainPulse();
      renderMyOnchain();
      renderRivalsOnchain();
      if (forceRefresh && !errs.length) notify('Synced live on-chain data for ' + state.onchainChain);
    }

    function renderOverviewOnchainPulse() {
      const me = state.onchainMyData;
      const riv = state.onchainRivalsData;
      const metaEl = document.getElementById('overviewOnchainMeta');
      const kpisEl = document.getElementById('overviewOnchainKpis');
      if (!metaEl || !kpisEl) return;

      if (!me && !riv) {
        metaEl.textContent = 'On-chain RPC scan unavailable — open On-Chain & Rivals to retry';
        return;
      }

      const chainLabel = (me?.chainName || riv?.chainName || state.onchainChain);
      const blk = me?.latestBlock || riv?.latestBlock || '—';
      const ethP = me?.ethPriceUsd || riv?.ethPriceUsd || 0;
      metaEl.textContent = chainLabel + ' · Block #' + Number(blk).toLocaleString('en-US') + ' · ETH ' + fmtUsd(ethP) + ' · Free public RPC';

      const wEth = me ? me.executionWallet.ethBalance + ' ETH' : '—';
      const wSub = me ? fmtUsd(me.executionWallet.ethBalanceUsd) + ' · ' + me.executionWallet.txCount + ' lifetime txs' : '—';
      const oUsd = me ? fmtUsd(me.ownerWallet.totalPortfolioUsd) : '—';
      const oSub = me ? me.ownerWallet.ethBalance + ' ETH · ' + me.ownerWallet.tokenBalances.length + ' ERC-20s' : '—';
      const myFillsVal = me ? me.summary.executedCount + ' (' + fmtUsd(me.summary.totalNetUsd) + ')' : '—';
      const myFillsSub = me ? 'Gross ' + fmtUsd(me.summary.totalGrossUsd) + ' · Gas ' + fmtUsd(me.summary.totalGasUsd) : '—';
      const rivVal = riv ? riv.summary.totalArbFills + ' arbs · ' + riv.summary.uniqueOperators + ' ops' : '—';
      const rivSub = riv
        ? 'You ' + riv.summary.ourSharePct.toFixed(1) + '% · Top rival ' + riv.summary.topRivalSharePct.toFixed(1) + '% · ' + fmtUsd(riv.summary.totalGrossUsd) + ' gross'
        : '—';

      kpisEl.innerHTML =
        '<div class="kpi"><div class="kpi-label">Execution Wallet</div><div class="kpi-value">' + esc(wEth) + '</div><div class="kpi-sub">' + esc(wSub) + '</div></div>' +
        '<div class="kpi"><div class="kpi-label">Owner Portfolio</div><div class="kpi-value">' + esc(oUsd) + '</div><div class="kpi-sub">' + esc(oSub) + '</div></div>' +
        '<div class="kpi"><div class="kpi-label">Your On-Chain Fills (' + esc(state.onchainHours) + 'h)</div><div class="kpi-value ' + (me && me.summary.totalNetUsd > 0 ? 'state-ok' : '') + '">' + esc(myFillsVal) + '</div><div class="kpi-sub">' + esc(myFillsSub) + '</div></div>' +
        '<div class="kpi"><div class="kpi-label">Live Rivals (' + esc(state.onchainMinutes) + 'm)</div><div class="kpi-value">' + esc(rivVal) + '</div><div class="kpi-sub">' + esc(rivSub) + '</div></div>';
    }

    function renderMyOnchain() {
      const d = state.onchainMyData;
      if (!d) return;

      document.getElementById('myOnchainMeta').textContent =
        d.chainName + ' · Head #' + Number(d.latestBlock).toLocaleString('en-US') +
        ' · ETH ' + fmtUsd(d.ethPriceUsd) +
        ' · Scanned ' + d.addresses.scannedExecutors.length + ' executors over ' + d.lookbackHours + 'h' +
        ' · via ' + d.rpcUsed.replace(/^https?:\\/\\//, '');

      const execStateText = d.executorStatus.paused === true
        ? '<span class="state-err">Paused</span>'
        : d.executorStatus.paused === false
          ? '<span class="state-ok">Active</span>'
          : 'Unknown';
      const opStateText = d.executorStatus.isOperator === true
        ? 'Operator verified'
        : d.executorStatus.isOperator === false
          ? 'Wallet not operator'
          : 'Operator unknown';

      document.getElementById('myOnchainKpis').innerHTML =
        '<div class="kpi"><div class="kpi-label">Execution Wallet</div><div class="kpi-value">' + esc(d.executionWallet.ethBalance) + ' ETH</div><div class="kpi-sub">' + esc(fmtUsd(d.executionWallet.ethBalanceUsd)) + ' · ' + esc(d.executionWallet.txCount.toLocaleString('en-US')) + ' txs · <a class="link" href="' + esc(d.executionWallet.explorerUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(shortAddr(d.executionWallet.address)) + '</a></div></div>' +
        '<div class="kpi"><div class="kpi-label">Owner Profit Wallet</div><div class="kpi-value">' + esc(fmtUsd(d.ownerWallet.totalPortfolioUsd)) + '</div><div class="kpi-sub">' + esc(d.ownerWallet.ethBalance) + ' ETH + ' + esc(fmtUsd(d.ownerWallet.tokensUsd)) + ' tokens · <a class="link" href="' + esc(d.ownerWallet.explorerUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(shortAddr(d.ownerWallet.address)) + '</a></div></div>' +
        '<div class="kpi"><div class="kpi-label">On-Chain Fills (' + esc(d.lookbackHours) + 'h)</div><div class="kpi-value ' + (d.summary.totalNetUsd > 0 ? 'state-ok' : d.summary.totalNetUsd < 0 ? 'state-err' : '') + '">' + esc(d.summary.executedCount) + ' · ' + esc(fmtUsd(d.summary.totalNetUsd)) + '</div><div class="kpi-sub">Gross ' + esc(fmtUsd(d.summary.totalGrossUsd)) + ' · Gas ' + esc(fmtUsd(d.summary.totalGasUsd)) + '</div></div>' +
        '<div class="kpi"><div class="kpi-label">Executor Contract</div><div class="kpi-value">' + execStateText + '</div><div class="kpi-sub">' + esc(opStateText) + ' · ' + esc(d.executorStatus.ethBalance) + ' ETH</div></div>';

      document.getElementById('myTradesMeta').textContent =
        d.trades.length + ' enriched Executed events (blocks #' + Number(d.fromBlock).toLocaleString('en-US') + ' – #' + Number(d.latestBlock).toLocaleString('en-US') + ')';

      const tradesWrap = document.getElementById('myTradesWrap');
      if (!d.trades.length) {
        tradesWrap.innerHTML =
          '<div class="empty"><strong>No Executed events in the last ' + esc(d.lookbackHours) + 'h on ' + esc(d.chainName) + '</strong>' +
          '<p>Scanned ' + esc(d.addresses.scannedExecutors.length) + ' Arbitron UnifiedExecutor contracts across ' + esc((Number(d.latestBlock) - Number(d.fromBlock)).toLocaleString('en-US')) + ' blocks. Try expanding the window to 3d or 7d, or switching chains.</p></div>';
      } else {
        tradesWrap.innerHTML =
          '<table><thead><tr>' +
            '<th>Time (UTC)</th><th>Block</th><th>Strategy / Flash</th><th>Route</th><th>Profit</th><th class="num">Gross USD</th><th class="num">Gas USD</th><th class="num">Net USD</th><th>Tx</th>' +
          '</tr></thead><tbody>' +
          d.trades.map((t) =>
            '<tr>' +
              '<td class="mono">' + esc(fmtTime(t.timestamp)) + '</td>' +
              '<td class="mono">#' + esc(Number(t.blockNumber).toLocaleString('en-US')) + '</td>' +
              '<td class="mono" style="font-size:12px">' + esc(t.strategy) + ' · ' + esc(t.flashSource) + '</td>' +
              '<td class="mono" style="font-size:12px">' + esc(t.route) + '</td>' +
              '<td class="mono">' + esc(t.profitAmount) + ' ' + esc(t.profitTokenSymbol) + '</td>' +
              '<td class="num">' + esc(fmtUsd(t.grossUsd)) + '</td>' +
              '<td class="num">' + esc(fmtUsd(t.gasUsd)) + '</td>' +
              '<td class="num ' + (t.netUsd >= 0 ? 'state-ok' : 'state-err') + '">' + esc(fmtUsd(t.netUsd)) + '</td>' +
              '<td style="white-space:nowrap">' +
                '<button class="btn btn-secondary" style="min-height:26px;padding:2px 8px;font-family:var(--mono);font-size:11px;margin-right:6px" data-oc-inspect-chain="' + esc(d.chain) + '" data-oc-inspect-tx="' + esc(t.txHash) + '">Inspect</button>' +
                '<a class="link mono" style="font-size:11px" href="' + esc(t.explorerUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(shortHash(t.txHash)) + '</a>' +
              '</td>' +
            '</tr>'
          ).join('') +
          '</tbody></table>';

        tradesWrap.querySelectorAll('[data-oc-inspect-tx]').forEach((btn) => {
          btn.addEventListener('click', () => openTxInInspector(btn.dataset.ocInspectChain, btn.dataset.ocInspectTx));
        });
      }

      // Owner token balances
      const tokWrap = document.getElementById('ownerTokensWrap');
      document.getElementById('ownerTokensMeta').textContent =
        d.ownerWallet.tokenBalances.length + ' non-zero allowlisted ERC-20s · Total ' + fmtUsd(d.ownerWallet.tokensUsd);
      if (!d.ownerWallet.tokenBalances.length) {
        tokWrap.innerHTML = '<div class="empty"><strong>No non-zero ERC-20 token balances on owner wallet</strong><p>Only native ETH (' + esc(d.ownerWallet.ethBalance) + ' ETH) is currently held on ' + esc(d.chainName) + '.</p></div>';
      } else {
        tokWrap.innerHTML =
          '<table><thead><tr><th>Token</th><th class="num">Balance</th><th class="num">Oracle Price</th><th class="num">Value USD</th></tr></thead><tbody>' +
          d.ownerWallet.tokenBalances.map((tb) =>
            '<tr>' +
              '<td><strong>' + esc(tb.symbol) + '</strong></td>' +
              '<td class="num">' + esc(tb.balance) + '</td>' +
              '<td class="num">' + (tb.priceUsd !== null ? esc(fmtUsd(tb.priceUsd)) : '—') + '</td>' +
              '<td class="num">' + esc(fmtUsd(tb.valueUsd)) + '</td>' +
            '</tr>'
          ).join('') +
          '</tbody></table>';
      }

      // TopUps & scanned contracts
      const topWrap = document.getElementById('myTopUpsWrap');
      document.getElementById('myTopUpsMeta').textContent =
        d.summary.topUpCount + ' TopUp events (' + d.summary.topUpEth + ' ETH) · ' + d.addresses.scannedExecutors.length + ' executors scanned';
      const rowsHtml = [];
      for (const tu of d.topUps) {
        rowsHtml.push(
          '<tr>' +
            '<td>TopUp #' + esc(Number(tu.blockNumber).toLocaleString('en-US')) + '</td>' +
            '<td class="num">' + esc(tu.amountEth) + ' ETH (' + esc(fmtUsd(tu.amountUsd)) + ')</td>' +
            '<td><a class="link mono" style="font-size:11px" href="' + esc(tu.explorerUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(shortHash(tu.txHash)) + '</a></td>' +
          '</tr>'
        );
      }
      for (const ex of d.addresses.scannedExecutors) {
        const isCur = ex.toLowerCase() === d.addresses.currentExecutor.toLowerCase();
        const exUrl = (d.chain === 'base' ? 'https://basescan.org/address/' : 'https://arbiscan.io/address/') + ex;
        rowsHtml.push(
          '<tr>' +
            '<td>' + (isCur ? '<span class="state-ok">Current Executor</span>' : '<span style="color:var(--muted)">Previous Executor</span>') + '</td>' +
            '<td class="mono" style="font-size:12px">' + esc(ex) + '</td>' +
            '<td><a class="link mono" style="font-size:11px" href="' + esc(exUrl) + '" target="_blank" rel="noopener noreferrer">Explorer</a></td>' +
          '</tr>'
        );
      }
      topWrap.innerHTML =
        '<table><thead><tr><th>Record</th><th>Detail</th><th>Link</th></tr></thead><tbody>' + rowsHtml.join('') + '</tbody></table>';
    }

    function renderRivalsOnchain() {
      const r = state.onchainRivalsData;
      if (!r) return;

      document.getElementById('rivalsMeta').textContent =
        r.chainName + ' · Scanned ' + r.blocksScanned.toLocaleString('en-US') + ' blocks (~' + r.lookbackMinutes + 'm)' +
        ' · ' + r.scanStats.swapLogsScanned.toLocaleString('en-US') + ' swap logs' +
        ' · ' + r.scanStats.multiPoolTxs.toLocaleString('en-US') + ' multi-pool txs' +
        ' · ' + r.scanStats.confirmedArbs + ' atomic arbs' +
        (r.scanStats.truncated ? ' (capped)' : '');

      const s = r.summary;
      document.getElementById('rivalsKpis').innerHTML =
        '<div class="kpi"><div class="kpi-label">Atomic Arb Fills</div><div class="kpi-value">' + esc(s.totalArbFills) + '</div><div class="kpi-sub">You: ' + esc(s.ourFills) + ' · Rivals: ' + esc(s.rivalFills) + '</div></div>' +
        '<div class="kpi"><div class="kpi-label">Share (Me vs Top Rival)</div><div class="kpi-value">' + esc(s.ourSharePct.toFixed(1)) + '% / ' + esc(s.topRivalSharePct.toFixed(1)) + '%</div><div class="kpi-sub">' + esc(s.uniqueOperators) + ' unique operators active</div></div>' +
        '<div class="kpi"><div class="kpi-label">Captured Arb Gross</div><div class="kpi-value ' + (s.totalNetUsd > 0 ? 'state-ok' : '') + '">' + esc(fmtUsd(s.totalGrossUsd)) + '</div><div class="kpi-sub">Gas ' + esc(fmtUsd(s.totalGasUsd)) + ' · Est. Net ' + esc(fmtUsd(s.totalNetUsd)) + '</div></div>' +
        '<div class="kpi"><div class="kpi-label">Median Gas Price</div><div class="kpi-value">' + esc(fmtGwei(s.medianGasGwei)) + ' gwei</div><div class="kpi-sub">Head #' + esc(Number(r.latestBlock).toLocaleString('en-US')) + '</div></div>';

      const lbWrap = document.getElementById('rivalsLeaderboardWrap');
      if (!r.leaderboard.length) {
        lbWrap.innerHTML =
          '<div class="empty"><strong>No confirmed multi-pool atomic arbs in this ' + esc(r.lookbackMinutes) + 'm window</strong>' +
          '<p>Scanned ' + esc(r.blocksScanned.toLocaleString('en-US')) + ' blocks and ' + esc(r.scanStats.swapLogsScanned.toLocaleString('en-US')) + ' swap logs. Try expanding the Rivals window to 15m or syncing again.</p></div>';
      } else {
        lbWrap.innerHTML =
          '<table><thead><tr>' +
            '<th class="num">#</th><th>Operator (EOA)</th><th class="num">Contracts</th><th class="num">Fills</th><th class="num">Share</th><th class="num">Gross USD</th><th class="num">Gas USD</th><th class="num">Gas %</th><th class="num">Est. Net</th><th class="num">Med. Gwei</th><th>Action</th>' +
          '</tr></thead><tbody>' +
          r.leaderboard.map((op) => {
            const selected = state.onchainOperatorFilter && state.onchainOperatorFilter.toLowerCase() === op.operator.toLowerCase();
            const labelHtml = op.ours
              ? '<span class="state-ok" style="font-weight:700">You (Arbitron)</span> <span class="mono" style="font-size:11px;color:var(--muted)">' + esc(shortAddr(op.operator)) + '</span>'
              : '<a class="link mono" href="' + esc(op.explorerUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(op.operator) + '</a>';
            return '<tr' + (selected ? ' style="background:var(--surface-2)"' : '') + '>' +
              '<td class="num">' + esc(op.rank) + '</td>' +
              '<td>' + labelHtml + '</td>' +
              '<td class="num">' + esc(op.contracts.length) + '</td>' +
              '<td class="num">' + esc(op.fills) + '</td>' +
              '<td class="num">' + esc(op.sharePct.toFixed(1)) + '%</td>' +
              '<td class="num">' + esc(fmtUsd(op.grossUsd)) + '</td>' +
              '<td class="num">' + esc(fmtUsd(op.gasUsd)) + '</td>' +
              '<td class="num">' + esc(op.costPctOfGross.toFixed(1)) + '%</td>' +
              '<td class="num ' + (op.netUsd >= 0 ? 'state-ok' : 'state-err') + '">' + esc(fmtUsd(op.netUsd)) + '</td>' +
              '<td class="num">' + esc(fmtGwei(op.medianGwei)) + '</td>' +
              '<td><button class="btn btn-secondary" style="min-height:26px;padding:2px 8px;font-size:11px" data-filter-op="' + esc(op.operator) + '">' + (selected ? 'Showing' : 'Filter') + '</button></td>' +
            '</tr>';
          }).join('') +
          '</tbody></table>';

        lbWrap.querySelectorAll('[data-filter-op]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const op = btn.dataset.filterOp;
            state.onchainOperatorFilter = state.onchainOperatorFilter.toLowerCase() === op.toLowerCase() ? '' : op;
            renderRivalsOnchain();
          });
        });
      }

      const clearBtn = document.getElementById('clearOpFilterBtn');
      clearBtn.style.display = state.onchainOperatorFilter ? 'inline-flex' : 'none';
      if (state.onchainOperatorFilter) {
        clearBtn.textContent = 'Clear ' + shortAddr(state.onchainOperatorFilter);
      }

      const filteredFills = r.fills.filter((f) => {
        if (state.onchainActorFilter === 'me' && !f.ours) return false;
        if (state.onchainActorFilter === 'rivals' && f.ours) return false;
        if (state.onchainOperatorFilter && f.operator.toLowerCase() !== state.onchainOperatorFilter.toLowerCase()) return false;
        return true;
      });

      const fillsWrap = document.getElementById('rivalsFillsWrap');
      if (!filteredFills.length) {
        fillsWrap.innerHTML =
          '<div class="empty"><strong>No arb fills match this filter</strong><p>Switch back to All actors or expand the scan window.</p></div>';
      } else {
        fillsWrap.innerHTML =
          '<table><thead><tr>' +
            '<th>Time (UTC)</th><th>Block</th><th>Actor</th><th class="num">Pools</th><th>Gained</th><th class="num">Gross USD</th><th class="num">Gas USD</th><th class="num">Net USD</th><th class="num">Gwei</th><th>Tx</th>' +
          '</tr></thead><tbody>' +
          filteredFills.map((f) =>
            '<tr>' +
              '<td class="mono">' + esc(fmtTime(f.timestamp)) + '</td>' +
              '<td class="mono">#' + esc(Number(f.blockNumber).toLocaleString('en-US')) + '</td>' +
              '<td>' + (f.ours ? '<span class="state-ok" style="font-weight:700">You (Arbitron)</span>' : '<span class="mono" style="font-size:12px">' + esc(shortAddr(f.operator)) + '</span>') + '</td>' +
              '<td class="num">' + esc(f.poolsCount) + '</td>' +
              '<td class="mono" style="font-size:12px">' + esc(f.gainedTokens.join(', ') || '—') + '</td>' +
              '<td class="num">' + esc(fmtUsd(f.grossUsd)) + '</td>' +
              '<td class="num">' + esc(fmtUsd(f.gasUsd)) + '</td>' +
              '<td class="num ' + (f.netUsd >= 0 ? 'state-ok' : 'state-err') + '">' + esc(fmtUsd(f.netUsd)) + '</td>' +
              '<td class="num">' + esc(fmtGwei(f.gasGwei)) + '</td>' +
              '<td style="white-space:nowrap">' +
                '<button class="btn btn-secondary" style="min-height:26px;padding:2px 8px;font-family:var(--mono);font-size:11px;margin-right:6px" data-rf-inspect-chain="' + esc(r.chain) + '" data-rf-inspect-tx="' + esc(f.txHash) + '">Inspect</button>' +
                '<a class="link mono" style="font-size:11px" href="' + esc(f.explorerUrl) + '" target="_blank" rel="noopener noreferrer">' + esc(shortHash(f.txHash)) + '</a>' +
              '</td>' +
            '</tr>'
          ).join('') +
          '</tbody></table>';

        fillsWrap.querySelectorAll('[data-rf-inspect-tx]').forEach((btn) => {
          btn.addEventListener('click', () => openTxInInspector(btn.dataset.rfInspectChain, btn.dataset.rfInspectTx));
        });
      }
    }

    wireSeg('onchainChainSeg', 'chain', (v) => {
      state.onchainChain = v;
      state.onchainOperatorFilter = '';
      populateAddrInputsFromDefaults();
      loadOnchainAll(false);
    });
    wireSeg('onchainHoursSeg', 'hours', (v) => {
      state.onchainHours = Number(v);
      loadOnchainAll(false);
    });
    wireSeg('onchainMinutesSeg', 'minutes', (v) => {
      state.onchainMinutes = Number(v);
      state.onchainOperatorFilter = '';
      loadOnchainAll(false);
    });
    wireSeg('rivalsActorSeg', 'actor', (v) => {
      state.onchainActorFilter = v;
      renderRivalsOnchain();
    });

    document.getElementById('syncOnchainBtn').addEventListener('click', () => loadOnchainAll(true));
    document.getElementById('openOnchainViewBtn').addEventListener('click', () => setView('onchain'));
    document.getElementById('clearOpFilterBtn').addEventListener('click', () => {
      state.onchainOperatorFilter = '';
      renderRivalsOnchain();
    });
    document.getElementById('toggleAddrConfigBtn').addEventListener('click', () => {
      const p = document.getElementById('onchainAddrPanel');
      const open = p.style.display !== 'none';
      p.style.display = open ? 'none' : 'block';
      if (!open) populateAddrInputsFromDefaults();
    });
    document.getElementById('applyAddrBtn').addEventListener('click', () => {
      state.onchainCustomAddrs.wallet = document.getElementById('ocWalletInput').value.trim();
      state.onchainCustomAddrs.owner = document.getElementById('ocOwnerInput').value.trim();
      state.onchainCustomAddrs.executor = document.getElementById('ocExecutorInput').value.trim();
      loadOnchainAll(true);
    });
    document.getElementById('resetAddrBtn').addEventListener('click', () => {
      state.onchainCustomAddrs = { wallet: '', owner: '', executor: '' };
      populateAddrInputsFromDefaults();
      loadOnchainAll(true);
    });

    wireSeg('ledgerSourceSeg', 'source', (v) => {
      state.ledgerSource = v;
      if (v === 'onchain') {
        state.ledgerRows = state.ledgerOnchainData?.rows || [];
        renderLedgerControls();
        renderLedger();
        if (!state.ledgerOnchainData) loadOnchainTrades(false);
      } else {
        state.ledgerRows = state.telemetry?.ledger?.rows || [];
        renderLedgerControls();
        renderLedger();
      }
    });

    document.getElementById('refreshBtn').addEventListener('click', async () => {
      await loadAll();
      await Promise.all([loadOnchainTrades(true), loadOnchainAll(true)]);
      notify('State & on-chain data refreshed');
    });

    loadAll().then(() => {
      populateAddrInputsFromDefaults();
      loadOnchainTrades(false);
      loadOnchainAll(false);
    });
  </script>
</body>
</html>`;
