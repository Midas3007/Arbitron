/**
 * Lightweight local dev server on port 3000 for previewing Arbitron's registry,
 * probing free public RPC + Arbitrum sequencer feed latency, and generating zero-cost env configs.
 * Does not handle private keys or sign transactions.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import WebSocket from 'ws';
import { CHAINS } from './config/chains.js';
import { TOKENS } from './config/registry/tokens.js';
import { FLASH_LOAN_WATERFALL, getProtocols } from './config/registry/venues.js';
import type { ChainKey, TokenInfo } from './config/types.js';
import { SEQUENCER_TX_URLS } from './core/rpc.js';

const PORT = Number(process.env.PORT ?? 3000);
const HOST = '0.0.0.0';

interface ProbeTarget {
  chain: 'arbitrum' | 'base';
  label: string;
  url: string;
  kind: 'http' | 'seq-ws';
}

const FREE_PROBE_TARGETS: readonly ProbeTarget[] = [
  { chain: 'arbitrum', label: 'Arbitrum Official Sequencer RPC', url: 'https://arb1.arbitrum.io/rpc', kind: 'http' },
  { chain: 'arbitrum', label: 'PublicNode Arbitrum', url: 'https://arbitrum-one-rpc.publicnode.com', kind: 'http' },
  { chain: 'arbitrum', label: '1RPC Arbitrum', url: 'https://1rpc.io/arb', kind: 'http' },
  { chain: 'arbitrum', label: 'dRPC Arbitrum', url: 'https://arbitrum.drpc.org', kind: 'http' },
  { chain: 'arbitrum', label: 'Arbitrum Sequencer Feed (Free WS)', url: 'wss://arb1-feed.arbitrum.io/feed', kind: 'seq-ws' },
  { chain: 'base', label: 'Base Official Sequencer RPC', url: 'https://mainnet.base.org', kind: 'http' },
  { chain: 'base', label: 'PublicNode Base', url: 'https://base-rpc.publicnode.com', kind: 'http' },
  { chain: 'base', label: '1RPC Base', url: 'https://1rpc.io/base', kind: 'http' },
  { chain: 'base', label: 'dRPC Base', url: 'https://base.drpc.org', kind: 'http' },
];

interface ProbeResult {
  chain: string;
  label: string;
  url: string;
  kind: 'http' | 'seq-ws';
  ok: boolean;
  ms: number;
  detail: string;
}

async function probeHttpRpc(target: ProbeTarget): Promise<ProbeResult> {
  const t0 = performance.now();
  try {
    const res = await fetch(target.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      signal: AbortSignal.timeout(4_000),
    });
    const body = (await res.json()) as { result?: string; error?: { message?: string } };
    const ms = Math.round(performance.now() - t0);
    if (!res.ok || body.error || !body.result) {
      return { ...target, ok: false, ms, detail: body.error?.message ?? `HTTP ${res.status}` };
    }
    return { ...target, ok: true, ms, detail: `block #${BigInt(body.result).toString()}` };
  } catch (e) {
    return { ...target, ok: false, ms: Math.round(performance.now() - t0), detail: (e as Error).message.slice(0, 80) };
  }
}

async function probeSequencerFeed(target: ProbeTarget): Promise<ProbeResult> {
  const t0 = performance.now();
  return new Promise((done) => {
    let settled = false;
    const finish = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.terminate();
      done({ ...target, ok, ms: Math.round(performance.now() - t0), detail });
    };
    const ws = new WebSocket(target.url, { handshakeTimeout: 4_000, perMessageDeflate: false });
    const timer = setTimeout(() => finish(false, 'timeout'), 4_500);
    let openMs = 0;
    ws.on('open', () => {
      openMs = Math.round(performance.now() - t0);
    });
    ws.on('message', (buf) => {
      try {
        const parsed = JSON.parse(buf.toString()) as { messages?: { sequenceNumber?: number }[] };
        const seq = parsed.messages?.[0]?.sequenceNumber;
        finish(true, `connected ${openMs}ms, seq #${seq ?? 'live'}`);
      } catch {
        finish(true, `connected ${openMs}ms, frame received`);
      }
    });
    ws.on('error', (e) => finish(false, e.message.slice(0, 80)));
    ws.on('close', (code) => finish(false, `closed (${code})`));
  });
}

function buildOverview() {
  const chainKeys = Object.keys(CHAINS) as ChainKey[];
  const chains = chainKeys.map((key) => {
    const cfg = CHAINS[key];
    const tokens: readonly TokenInfo[] = TOKENS[key];
    const hubs = tokens.filter((t) => t.hub).length;
    const protocols = getProtocols(key);
    const venues = Object.keys(protocols).filter((k) => Boolean(protocols[k as keyof typeof protocols]));
    const flashSources = FLASH_LOAN_WATERFALL[key].map((s) => s.kind);
    return {
      key,
      name: cfg.name,
      chainId: cfg.chainId,
      blockTimeMs: cfg.blockTimeMs,
      l1Fee: cfg.l1Fee.kind,
      ordering: cfg.ordering,
      tokens: tokens.length,
      hubs,
      nonHubTwoHop: tokens.length - hubs,
      venues,
      flashSources,
      sequencerTxUrl: SEQUENCER_TX_URLS[key] ?? null,
    };
  });

  return {
    name: 'Arbitron',
    version: '0.1.0',
    chains,
    speedFeatures: [
      { title: 'Zero-RPC Local Feed Decoder', detail: 'Decodes Uniswap V2/V3/V4, SwapRouter, Universal Router, Pancake, Sushi & Camelot swaps locally in <0.2 ms from Arbitrum’s free sequencer feed.' },
      { title: 'Hot-Path Cache Elimination', detail: 'Reads baseFee, blockNumber, wallet balance, slot0 price checks, and OP Stack L1 fees from memory instead of 4–6 sequential RPC calls per trade.' },
      { title: 'Free Multi-RPC Split & Sequencer Fan-Out', detail: 'Latency-ranks hot trading RPCs, rotates background polling to secondary RPCs, and fans out signed txs directly to official free sequencer endpoints.' },
      { title: 'Non-Hub 2-Hop & Native-ETH V4 Coverage', detail: 'Enumerates 2-hop cross-DEX loops across all allowlisted tokens (WBTC/cbBTC, WBTC/EVA, wstETH/weETH, DAI/USDC.e) and flags native-ETH V4 swaps.' },
    ],
    flags: {
      DRY_RUN: process.env.DRY_RUN ?? 'true',
      ARBITRUM_FEED_TRADING: process.env.ARBITRUM_FEED_TRADING ?? 'false',
      FEED_LOCAL_ONLY: process.env.FEED_LOCAL_ONLY ?? 'false',
      FEED_FAST_SEND: process.env.FEED_FAST_SEND ?? 'false',
      FAST_SEND_BLOCK: process.env.FAST_SEND_BLOCK ?? 'false',
      FAST_SEND_ALLOW_UNCHECKED: process.env.FAST_SEND_ALLOW_UNCHECKED ?? 'false',
    },
  };
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Arbitron — Multi-Chain EVM Arbitrage Engine</title>
  <style>
    :root {
      --bg: #07080b;
      --panel: #0e1117;
      --panel-2: #131821;
      --border: #232a36;
      --text: #e2e6ec;
      --muted: #8b95a5;
      --base: #0052ff;
      --arb: #28a0f0;
      --red: #ff2a3d;
      --green: #22c55e;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
      background-image: linear-gradient(rgba(255,255,255,0.025) 1px, transparent 1px),
                        linear-gradient(90deg, rgba(255,255,255,0.025) 1px, transparent 1px);
      background-size: 32px 32px;
    }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 32px 20px 64px; }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      padding-bottom: 24px;
      border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 14px; }
    .brand img { width: 44px; height: 44px; border: 1px solid var(--border); }
    h1 { margin: 0; font-size: 1.45rem; letter-spacing: 0.04em; text-transform: uppercase; }
    .sub { color: var(--muted); font-size: 0.9rem; margin-top: 2px; }
    .actions { display: flex; gap: 10px; align-items: center; }
    button {
      background: var(--base);
      color: #fff;
      border: 1px solid rgba(255,255,255,0.16);
      padding: 10px 16px;
      font-family: var(--mono);
      font-size: 0.82rem;
      letter-spacing: 0.03em;
      cursor: pointer;
    }
    button:hover { filter: brightness(1.12); }
    button:disabled { opacity: 0.55; cursor: wait; }
    button.secondary { background: var(--panel-2); color: var(--text); border-color: var(--border); }
    h2 {
      margin: 32px 0 14px;
      font-size: 0.85rem;
      text-transform: uppercase;
      letter-spacing: 0.12em;
      color: var(--muted);
    }
    .grid { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      padding: 16px;
    }
    .card h3 { margin: 0 0 6px; font-size: 0.98rem; display: flex; justify-content: space-between; align-items: center; }
    .card p { margin: 0; color: var(--muted); font-size: 0.86rem; }
    .tag {
      font-family: var(--mono);
      font-size: 0.72rem;
      padding: 2px 6px;
      border: 1px solid var(--border);
      color: var(--arb);
    }
    .tag.base { color: #6ea8ff; }
    .kv {
      display: grid;
      grid-template-columns: 1fr auto;
      gap: 6px 12px;
      margin-top: 12px;
      font-size: 0.82rem;
      font-family: var(--mono);
    }
    .kv span:nth-child(odd) { color: var(--muted); }
    table {
      width: 100%;
      border-collapse: collapse;
      background: var(--panel);
      border: 1px solid var(--border);
      font-family: var(--mono);
      font-size: 0.82rem;
    }
    th, td {
      text-align: left;
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
    }
    th { color: var(--muted); font-weight: 500; text-transform: uppercase; font-size: 0.72rem; letter-spacing: 0.08em; }
    .ok { color: var(--green); }
    .err { color: var(--red); }
    .env-grid { display: grid; gap: 14px; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); }
    pre {
      margin: 10px 0 0;
      padding: 12px;
      background: #090b10;
      border: 1px solid var(--border);
      overflow-x: auto;
      font-family: var(--mono);
      font-size: 0.78rem;
      color: #cbd5e1;
    }
    .row-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="brand">
        <img src="/assets/logo-mark.svg" alt="Arbitron" />
        <div>
          <h1>Arbitron</h1>
          <div class="sub">Zero-RPC Sequencer Feed &amp; Free Multi-RPC Arbitrage Engine</div>
        </div>
      </div>
      <div class="actions">
        <button id="probeBtn">Probe Free RPCs &amp; Arb Feed</button>
      </div>
    </header>

    <h2>Free-RPC Speed Upgrades</h2>
    <div id="features" class="grid"></div>

    <h2>Live Free Endpoint Latency Probe</h2>
    <div id="probeWrap">
      <table>
        <thead>
          <tr><th>Chain</th><th>Endpoint</th><th>Status</th><th>RTT</th><th>Detail</th></tr>
        </thead>
        <tbody id="probeBody">
          <tr><td colspan="5" style="color:var(--muted)">Click "Probe Free RPCs &amp; Arb Feed" to measure live latency from this host.</td></tr>
        </tbody>
      </table>
    </div>

    <h2>Configured Chain Registry</h2>
    <div id="chains" class="grid"></div>

    <h2>Zero-Cost Environment Templates</h2>
    <div class="env-grid">
      <div class="card">
        <div class="row-head">
          <h3>Arbitrum (Free Sequencer Feed + Zero-RPC Local Decode)</h3>
          <button class="secondary copy-btn" data-target="envArb">Copy</button>
        </div>
        <pre id="envArb">ENABLED_CHAINS=arbitrum
ARBITRUM_HTTP_RPC_URLS=https://arb1.arbitrum.io/rpc,https://arbitrum-one-rpc.publicnode.com,https://1rpc.io/arb,https://arbitrum.drpc.org
ARBITRUM_WS_RPC_URLS=wss://arbitrum-one-rpc.publicnode.com,wss://arbitrum.drpc.org
ARBITRUM_SEQUENCER_FEED_URL=wss://arb1-feed.arbitrum.io/feed
ARBITRUM_FEED_TRADING=true
FEED_LOCAL_ONLY=true
FEED_FAST_SEND=true
FAST_SEND_BLOCK=true
FAST_SEND_ALLOW_UNCHECKED=true
FEED_FAST_MAX_REVERT_USD_PER_DAY=0.50
MIN_PROFIT_USD=0.10
RACE_SWAP_STREAM=false</pre>
      </div>
      <div class="card">
        <div class="row-head">
          <h3>Base (Free Multi-RPC + Cached L1 Fee + Fast-Send)</h3>
          <button class="secondary copy-btn" data-target="envBase">Copy</button>
        </div>
        <pre id="envBase">ENABLED_CHAINS=base
BASE_HTTP_RPC_URLS=https://mainnet.base.org,https://base-rpc.publicnode.com,https://1rpc.io/base,https://base.drpc.org
BASE_WS_RPC_URLS=wss://base-rpc.publicnode.com,wss://base.drpc.org
FEED_FAST_SEND=true
FAST_SEND_BLOCK=true
FAST_SEND_ALLOW_UNCHECKED=true
FEED_FAST_MAX_REVERT_USD_PER_DAY=0.50
MIN_PROFIT_USD=0.10
RACE_SWAP_STREAM=false</pre>
      </div>
    </div>
  </div>

  <script>
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

    async function loadOverview() {
      const res = await fetch('/api/overview');
      const data = await res.json();
      document.getElementById('features').innerHTML = data.speedFeatures.map((f) =>
        '<div class="card"><h3>' + esc(f.title) + '</h3><p>' + esc(f.detail) + '</p></div>'
      ).join('');

      document.getElementById('chains').innerHTML = data.chains.map((c) =>
        '<div class="card">' +
          '<h3>' + esc(c.name) + ' <span class="tag ' + (c.key === 'base' ? 'base' : '') + '">ID ' + esc(c.chainId) + '</span></h3>' +
          '<div class="kv">' +
            '<span>Block time</span><span>' + esc(c.blockTimeMs) + ' ms</span>' +
            '<span>Tokens (hubs / 2-hop extra)</span><span>' + esc(c.tokens) + ' (' + esc(c.hubs) + ' / +' + esc(c.nonHubTwoHop) + ')</span>' +
            '<span>DEX Venues</span><span>' + esc(c.venues.length) + '</span>' +
            '<span>Flash Sources</span><span>' + esc(c.flashSources.join(', ') || 'none') + '</span>' +
            '<span>Free Sequencer Fan-Out</span><span>' + esc(c.sequencerTxUrl ? 'enabled' : 'rpc list') + '</span>' +
          '</div>' +
        '</div>'
      ).join('');
    }

    async function runProbe() {
      const btn = document.getElementById('probeBtn');
      const body = document.getElementById('probeBody');
      btn.disabled = true;
      btn.textContent = 'Probing...';
      body.innerHTML = '<tr><td colspan="5" style="color:var(--muted)">Measuring live RTT to free Arbitrum &amp; Base endpoints...</td></tr>';
      try {
        const res = await fetch('/api/probe', { method: 'POST' });
        const { results } = await res.json();
        results.sort((a, b) => (a.chain === b.chain ? (a.ok === b.ok ? a.ms - b.ms : a.ok ? -1 : 1) : a.chain.localeCompare(b.chain)));
        body.innerHTML = results.map((r) =>
          '<tr>' +
            '<td>' + esc(r.chain) + '</td>' +
            '<td>' + esc(r.label) + '</td>' +
            '<td class="' + (r.ok ? 'ok' : 'err') + '">' + (r.ok ? 'OK' : 'FAIL') + '</td>' +
            '<td>' + esc(r.ms) + ' ms</td>' +
            '<td>' + esc(r.detail) + '</td>' +
          '</tr>'
        ).join('');
      } catch (e) {
        body.innerHTML = '<tr><td colspan="5" class="err">' + esc(e.message) + '</td></tr>';
      } finally {
        btn.disabled = false;
        btn.textContent = 'Probe Free RPCs & Arb Feed';
      }
    }

    document.getElementById('probeBtn').addEventListener('click', runProbe);
    document.querySelectorAll('.copy-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const el = document.getElementById(btn.dataset.target);
        if (!el) return;
        await navigator.clipboard.writeText(el.textContent);
        const orig = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = orig; }, 1200);
      });
    });

    loadOverview();
  </script>
</body>
</html>`;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(payload);
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (url.pathname === '/health') {
    return sendJson(res, 200, { ok: true, service: 'arbitron-dev' });
  }

  if (url.pathname === '/assets/logo-mark.svg') {
    try {
      const svg = await readFile(resolve(process.cwd(), 'assets/logo-mark.svg'));
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=3600' });
      res.end(svg);
      return;
    } catch {
      res.writeHead(404).end('Not found');
      return;
    }
  }

  if (url.pathname === '/api/overview' && req.method === 'GET') {
    return sendJson(res, 200, buildOverview());
  }

  if (url.pathname === '/api/probe' && (req.method === 'POST' || req.method === 'GET')) {
    const results = await Promise.all(
      FREE_PROBE_TARGETS.map((t) => (t.kind === 'http' ? probeHttpRpc(t) : probeSequencerFeed(t))),
    );
    return sendJson(res, 200, { measuredAt: new Date().toISOString(), results });
  }

  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(DASHBOARD_HTML);
    return;
  }

  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

const server = createServer((req, res) => {
  void handleRequest(req, res).catch((err) => {
    if (!res.headersSent) sendJson(res, 500, { error: (err as Error).message });
  });
});

server.listen(PORT, HOST, () => {
  // eslint-disable-next-line no-console
  console.log(`Arbitron dev server listening on http://${HOST}:${PORT}`);
});
