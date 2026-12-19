/**
 * Arbitron Operations Dashboard HTTP server (port 3000).
 *
 * Serves the Arbitron dashboard UI plus read-only/diagnostic APIs:
 *  - GET  /api/overview      Chain registry, token allowlists, DEX venues, safe runtime flags
 *  - GET  /api/telemetry     Persisted circuit-breaker state & local trade ledger CSV rows
 *  - POST /api/breaker/reset Clears a local latched breaker-<chain>.json state file
 *  - POST /api/probe         Live RTT latency probe of free Arbitrum/Base RPCs + sequencer feed
 *  - POST /api/inspect-tx    Live on-chain receipt + UnifiedExecutor calldata + revert inspector
 *
 * Never handles private keys or signs transactions.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { formatGwei, formatUnits, getAddress, isAddress, type Address, type Hex } from 'viem';
import WebSocket from 'ws';
import { CHAINS } from './config/chains.js';
import { TOKENS } from './config/registry/tokens.js';
import { FLASH_LOAN_WATERFALL, getProtocols } from './config/registry/venues.js';
import type { ChainKey, TokenInfo } from './config/types.js';
import {
  fetchMyOnchainHistory,
  fetchRivalOnchainActivity,
  resolveDeploymentDefaults,
  type SupportedOnchainChain,
} from './core/onchainHistory.js';
import {
  archiveRpcUrls,
  diagnoseRevertedTxTaker,
  fetchWalletAttemptsAndTakers,
  replayRevertReason,
  type GapTakerInfo,
} from './core/onchainMisses.js';
import { decodeExecute, FLASH_SOURCE, STRATEGY, VENUE, type Plan } from './core/planCodec.js';
import { SEQUENCER_TX_URLS } from './core/rpc.js';
import { RpcBudgetTracker } from './core/rpcBudget.js';
import { DASHBOARD_HTML } from './dashboardHtml.js';
import { parseLedgerCsv } from './monitoring/ledger.js';

const PORT = Number(process.env.PORT ?? 3000);
const HOST = '0.0.0.0';

const CHAIN_KEYS = Object.keys(CHAINS) as ChainKey[];

const STRATEGY_LABEL: Record<number, string> = Object.fromEntries(
  Object.entries(STRATEGY).map(([k, v]) => [v, k]),
);
const FLASH_LABEL: Record<number, string> = Object.fromEntries(
  Object.entries(FLASH_SOURCE).map(([k, v]) => [v, k]),
);
const VENUE_LABEL: Record<number, string> = Object.fromEntries(
  Object.entries(VENUE).map(([k, v]) => [v, k]),
);

const EXPLORER_TX: Record<'arbitrum' | 'base', string> = {
  arbitrum: 'https://arbiscan.io/tx/',
  base: 'https://basescan.org/tx/',
};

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

function resolveStateDir(): string | undefined {
  if (process.env.CB_STATE_DIR) return resolve(process.env.CB_STATE_DIR);
  const fallback = resolve(process.cwd(), 'var');
  return existsSync(fallback) ? fallback : undefined;
}

function resolveLedgerDir(): string | undefined {
  if (process.env.LEDGER_DIR) return resolve(process.env.LEDGER_DIR);
  const stateDir = resolveStateDir();
  if (stateDir) {
    const sub = join(stateDir, 'ledger');
    if (existsSync(sub)) return sub;
  }
  return undefined;
}

function buildOverview() {
  const tokenLists: Record<string, readonly TokenInfo[]> = {};
  const chains = CHAIN_KEYS.map((key) => {
    const cfg = CHAINS[key];
    const tokens: readonly TokenInfo[] = TOKENS[key];
    tokenLists[key] = tokens;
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
    chains,
    tokenLists,
    deployments: {
      arbitrum: resolveDeploymentDefaults('arbitrum'),
      base: resolveDeploymentDefaults('base'),
    },
    flags: {
      DRY_RUN: process.env.DRY_RUN ?? 'true',
      LIVE: process.env.LIVE ?? 'true',
      ENABLED_CHAINS: process.env.ENABLED_CHAINS ?? '',
      ARBITRUM_FEED_TRADING: process.env.ARBITRUM_FEED_TRADING ?? 'false',
      FEED_LOCAL_ONLY: process.env.FEED_LOCAL_ONLY ?? 'false',
      FEED_SIM_SELECTIVE: process.env.FEED_SIM_SELECTIVE ?? 'true',
      FEED_FAST_SEND: process.env.FEED_FAST_SEND ?? 'true',
      FAST_SEND_BLOCK: process.env.FAST_SEND_BLOCK ?? 'false',
      FAST_SEND_ALLOW_UNCHECKED: process.env.FAST_SEND_ALLOW_UNCHECKED ?? 'false',
      RACE_SWAP_STREAM: process.env.RACE_SWAP_STREAM ?? 'false',
      ALLOW_METERED_WS: process.env.ALLOW_METERED_WS ?? 'false',
      MIN_PROFIT_USD: process.env.MIN_PROFIT_USD ?? '2',
      RPC_MONTHLY_CU_LIMIT: process.env.RPC_MONTHLY_CU_LIMIT ?? '30000000',
      RPC_BUDGET_UTILIZATION: process.env.RPC_BUDGET_UTILIZATION ?? '0.95',
      RPC_FAILOVER_THRESHOLD: process.env.RPC_FAILOVER_THRESHOLD ?? '2',
      RPC_FAILOVER_COOLDOWN_MS: process.env.RPC_FAILOVER_COOLDOWN_MS ?? '60000',
      QUIET_POLL_MS: process.env.QUIET_POLL_MS ?? '4000',
    },
  };
}

interface PersistedBreaker {
  day?: string;
  gasUsd?: number;
  pnlUsd?: number;
  recent?: boolean[];
  latched?: string;
  latchedAt?: number;
  faultTripsToday?: number;
  lostRaces?: number;
  cancels?: number;
  faults?: number;
}

async function readTelemetry(requestedDate?: string) {
  const stateDir = resolveStateDir();
  const ledgerDir = resolveLedgerDir();
  const killFile = resolve(process.env.KILL_SWITCH_FILE ?? './var/KILL');
  const killSwitchActive = existsSync(killFile);

  const breakers = await Promise.all(
    CHAIN_KEYS.map(async (chain) => {
      const file = stateDir ? join(stateDir, `breaker-${chain}.json`) : undefined;
      if (!file || !existsSync(file)) {
        return { chain, present: false, day: '', gasUsd: 0, pnlUsd: 0, lostRaces: 0, cancels: 0, faults: 0, latched: null as string | null };
      }
      try {
        const raw = JSON.parse(await readFile(file, 'utf8')) as PersistedBreaker;
        return {
          chain,
          present: true,
          day: raw.day ?? '',
          gasUsd: Number(raw.gasUsd) || 0,
          pnlUsd: Number(raw.pnlUsd) || 0,
          lostRaces: Number(raw.lostRaces) || 0,
          cancels: Number(raw.cancels) || 0,
          faults: Number(raw.faults) || 0,
          latched: raw.latched ?? null,
        };
      } catch {
        return { chain, present: true, day: '', gasUsd: 0, pnlUsd: 0, lostRaces: 0, cancels: 0, faults: 0, latched: 'unreadable breaker file' };
      }
    }),
  );

  let availableDates: string[] = [];
  if (ledgerDir && existsSync(ledgerDir)) {
    const files = await readdir(ledgerDir).catch(() => [] as string[]);
    availableDates = files
      .map((f) => /^trades-(\d{4}-\d{2}-\d{2})\.csv$/.exec(f)?.[1])
      .filter((d): d is string => Boolean(d))
      .sort()
      .reverse();
  }
  const todayUtc = new Date().toISOString().slice(0, 10);
  const safeDate = requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : (availableDates[0] ?? todayUtc);
  let rows: Record<string, string>[] = [];
  if (ledgerDir) {
    const csvPath = join(ledgerDir, `trades-${safeDate}.csv`);
    if (existsSync(csvPath)) {
      rows = parseLedgerCsv(await readFile(csvPath, 'utf8').catch(() => ''));
    }
  }

  let sent = 0;
  let wins = 0;
  let dryRuns = 0;
  let netUsd = 0;
  let grossUsd = 0;
  for (const r of rows) {
    if (r.status === 'included') {
      sent++;
      netUsd += Number(r.netUsd) || 0;
      grossUsd += Number(r.grossUsd) || 0;
      if (!r.revert) wins++;
    } else if (r.status === 'dry-run') {
      dryRuns++;
    }
  }

  const budgetFile = stateDir ? join(stateDir, 'rpc-budget.json') : undefined;
  const budgetTracker = new RpcBudgetTracker({
    monthlyLimitCu: Number(process.env.RPC_MONTHLY_CU_LIMIT ?? 30_000_000),
    utilization: Number(process.env.RPC_BUDGET_UTILIZATION ?? 0.95),
    failoverThreshold: Number(process.env.RPC_FAILOVER_THRESHOLD ?? 2),
    failoverCooldownMs: Number(process.env.RPC_FAILOVER_COOLDOWN_MS ?? 60_000),
    stateFile: budgetFile && existsSync(budgetFile) ? budgetFile : undefined,
  });

  return {
    stateDir: stateDir ?? null,
    ledgerDir: ledgerDir ?? null,
    killSwitchActive,
    breakers,
    rpcBudget: {
      present: Boolean(budgetFile && existsSync(budgetFile)),
      logLine: budgetTracker.formatLogLine(),
      snapshot: budgetTracker.snapshot(),
    },
    ledger: {
      date: safeDate,
      availableDates,
      summary: { sent, wins, dryRuns, netUsd, grossUsd },
      rows,
    },
  };
}

async function resetLocalBreaker(chain: ChainKey): Promise<void> {
  const stateDir = resolveStateDir();
  if (!stateDir) throw new Error('No local CB_STATE_DIR found on this host (use Telegram /resume for Railway).');
  const file = join(stateDir, `breaker-${chain}.json`);
  if (!existsSync(file)) throw new Error(`No breaker file found for ${chain}.`);
  const raw = JSON.parse(await readFile(file, 'utf8')) as PersistedBreaker;
  raw.latched = undefined;
  raw.latchedAt = undefined;
  raw.recent = [];
  await writeFile(`${file}.tmp`, JSON.stringify(raw), 'utf8');
  await rename(`${file}.tmp`, file);
}

async function inspectTransaction(chain: 'arbitrum' | 'base', hash: Hex) {
  const rpcUrl = SEQUENCER_TX_URLS[chain]!;
  const rpc = async <T>(method: string, params: unknown[]): Promise<T> => {
    const res = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(8_000),
    });
    const body = (await res.json()) as { result?: T; error?: { message?: string } };
    if (!res.ok || body.error) throw new Error(body.error?.message ?? `RPC HTTP ${res.status}`);
    return body.result as T;
  };

  interface RawReceipt {
    blockNumber: Hex;
    transactionIndex?: Hex;
    status: Hex;
    gasUsed: Hex;
    effectiveGasPrice: Hex;
    gasUsedForL1?: Hex;
    l1Fee?: Hex;
    from: Address;
    to: Address | null;
  }
  interface RawTx {
    from: Address;
    to: Address | null;
    input: Hex;
  }

  const [receipt, tx] = await Promise.all([
    rpc<RawReceipt | null>('eth_getTransactionReceipt', [hash]),
    rpc<RawTx | null>('eth_getTransactionByHash', [hash]),
  ]);
  if (!receipt || !tx) throw new Error(`Transaction not found on ${chain}`);

  const blockNumber = BigInt(receipt.blockNumber);
  const txIndex = receipt.transactionIndex ? Number(BigInt(receipt.transactionIndex)) : 0;
  const gasUsed = BigInt(receipt.gasUsed);
  const gasUsedForL1 = receipt.gasUsedForL1 ? BigInt(receipt.gasUsedForL1) : null;
  const l2GasUsed = gasUsedForL1 !== null && gasUsed > gasUsedForL1 ? gasUsed - gasUsedForL1 : gasUsed;
  const effectiveGasPrice = BigInt(receipt.effectiveGasPrice);
  const gasGwei = Number(formatGwei(effectiveGasPrice));
  const l1Fee = receipt.l1Fee ? BigInt(receipt.l1Fee) : 0n;
  const costWei = gasUsed * effectiveGasPrice + l1Fee;
  const status = receipt.status === '0x1' ? 'success' : 'reverted';

  const tokenList: readonly TokenInfo[] = TOKENS[chain];
  const byAddr = new Map(tokenList.map((t) => [t.address.toLowerCase(), t]));
  const sym = (a: Address) => byAddr.get(a.toLowerCase())?.symbol ?? `${a.slice(0, 6)}…${a.slice(-4)}`;

  let decodedPlanRaw: Plan | null = null;
  let decodedPlan: {
    strategy: string;
    flashSource: string;
    flashTokenSymbol: string;
    flashAmountFormatted: string;
    checksCount: number;
    hops: { venue: string; tokenInSymbol: string; tokenOutSymbol: string; pool: Address }[];
  } | null = null;
  try {
    const { strategyId, plan } = decodeExecute(tx.input);
    decodedPlanRaw = plan;
    const ft = byAddr.get(plan.flashToken.toLowerCase());
    decodedPlan = {
      strategy: STRATEGY_LABEL[strategyId] ?? String(strategyId),
      flashSource: FLASH_LABEL[plan.flashSource] ?? String(plan.flashSource),
      flashTokenSymbol: sym(plan.flashToken),
      flashAmountFormatted: ft ? Number(formatUnits(plan.flashAmount, ft.decimals)).toLocaleString('en-US', { maximumFractionDigits: 6 }) : plan.flashAmount.toString(),
      checksCount: plan.checks.length,
      hops: plan.hops.map((h) => ({
        venue: VENUE_LABEL[h.venue] ?? String(h.venue),
        tokenInSymbol: sym(h.tokenIn),
        tokenOutSymbol: sym(h.tokenOut),
        pool: h.pool,
      })),
    };
  } catch {
    decodedPlan = null;
  }

  let revertClass: { kind: string; why: string } | null = null;
  let takenBy: GapTakerInfo | null = null;
  if (status === 'reverted' && tx.to) {
    const [cls, taker] = await Promise.all([
      replayRevertReason({
        chain,
        from: tx.from,
        to: tx.to,
        input: tx.input,
        blockNumber,
        gasUsed,
        gasUsedForL1: gasUsedForL1 ?? undefined,
        archiveUrls: [...archiveRpcUrls(chain), rpcUrl],
      }),
      decodedPlanRaw
        ? diagnoseRevertedTxTaker({
            chain,
            txHash: hash,
            blockNumber,
            txIndex,
            ourGasGwei: gasGwei,
            plan: decodedPlanRaw,
            ourWallets: [tx.from],
            ourExecutors: [tx.to],
          }).catch(() => null)
        : Promise.resolve(null),
    ]);
    revertClass = {
      kind: cls.kind === 'missed' ? 'lost-race' : 'fault',
      why: cls.detail || cls.reason,
    };
    takenBy = taker;
  }

  return {
    chain,
    hash,
    status,
    from: tx.from,
    to: tx.to,
    blockNumber: blockNumber.toString(),
    txIndex,
    gasUsed: gasUsed.toString(),
    gasUsedForL1: gasUsedForL1 !== null ? gasUsedForL1.toString() : null,
    l2GasUsed: l2GasUsed.toString(),
    gasGwei,
    costEth: Number(formatUnits(costWei, 18)).toFixed(6),
    explorerUrl: `${EXPLORER_TX[chain]}${hash}`,
    plan: decodedPlan,
    revertClass,
    takenBy,
  };
}

async function readJsonBody(req: IncomingMessage, maxBytes = 32_768): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) throw new Error('Request body too large');
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('Invalid JSON object');
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (url.pathname === '/health') {
    return sendJson(res, 200, { ok: true, service: 'arbitron-dashboard' });
  }

  if (url.pathname === '/assets/logo-mark.svg' || url.pathname === '/assets/logo.svg') {
    const fileName = url.pathname.endsWith('logo.svg') ? 'assets/logo.svg' : 'assets/logo-mark.svg';
    try {
      const svg = await readFile(resolve(process.cwd(), fileName));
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

  if (url.pathname === '/api/telemetry' && req.method === 'GET') {
    const date = url.searchParams.get('date') ?? undefined;
    return sendJson(res, 200, await readTelemetry(date));
  }

  if (url.pathname === '/api/breaker/reset' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const chain = body.chain;
    if (typeof chain !== 'string' || !CHAIN_KEYS.includes(chain as ChainKey)) {
      return sendJson(res, 400, { error: 'Invalid chain key' });
    }
    try {
      await resetLocalBreaker(chain as ChainKey);
      return sendJson(res, 200, { ok: true, chain });
    } catch (e) {
      return sendJson(res, 400, { error: (e as Error).message });
    }
  }

  if (url.pathname === '/api/probe' && (req.method === 'POST' || req.method === 'GET')) {
    const results = await Promise.all(
      FREE_PROBE_TARGETS.map((t) => (t.kind === 'http' ? probeHttpRpc(t) : probeSequencerFeed(t))),
    );
    return sendJson(res, 200, { measuredAt: new Date().toISOString(), results });
  }

  if (url.pathname === '/api/inspect-tx' && req.method === 'POST') {
    const body = await readJsonBody(req);
    const chain = body.chain;
    const hash = body.hash;
    if (chain !== 'arbitrum' && chain !== 'base') {
      return sendJson(res, 400, { error: 'Chain must be arbitrum or base' });
    }
    if (typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      return sendJson(res, 400, { error: 'Hash must be a 0x-prefixed 64-hex string' });
    }
    try {
      const info = await inspectTransaction(chain, hash as Hex);
      return sendJson(res, 200, info);
    } catch (e) {
      return sendJson(res, 400, { error: (e as Error).message });
    }
  }

  if (url.pathname === '/api/onchain/me' && req.method === 'GET') {
    const chainParam = url.searchParams.get('chain') ?? 'arbitrum';
    if (chainParam !== 'arbitrum' && chainParam !== 'base') {
      return sendJson(res, 400, { error: 'Chain must be arbitrum or base' });
    }
    const hoursRaw = Number(url.searchParams.get('hours') ?? '24');
    const lookbackHours = Number.isFinite(hoursRaw) ? Math.max(1, Math.min(168, hoursRaw)) : 24;
    const walletParam = url.searchParams.get('wallet')?.trim();
    const ownerParam = url.searchParams.get('owner')?.trim();
    const executorParam = url.searchParams.get('executor')?.trim();
    if (walletParam && !isAddress(walletParam)) return sendJson(res, 400, { error: 'Invalid wallet address' });
    if (ownerParam && !isAddress(ownerParam)) return sendJson(res, 400, { error: 'Invalid owner address' });
    if (executorParam && !isAddress(executorParam)) return sendJson(res, 400, { error: 'Invalid executor address' });
    const forceRefresh = url.searchParams.get('refresh') === '1';
    try {
      const data = await fetchMyOnchainHistory({
        chain: chainParam as SupportedOnchainChain,
        lookbackHours,
        executionWallet: walletParam ? getAddress(walletParam) : undefined,
        ownerWallet: ownerParam ? getAddress(ownerParam) : undefined,
        currentExecutor: executorParam ? getAddress(executorParam) : undefined,
        forceRefresh,
      });
      return sendJson(res, 200, data);
    } catch (e) {
      return sendJson(res, 502, { error: `On-chain fetch failed: ${(e as Error).message}` });
    }
  }

  if (url.pathname === '/api/onchain/trades' && req.method === 'GET') {
    const hoursRaw = Number(url.searchParams.get('hours') ?? '24');
    const lookbackHours = Number.isFinite(hoursRaw) ? Math.max(1, Math.min(168, hoursRaw)) : 24;
    const walletParam = url.searchParams.get('wallet')?.trim();
    const ownerParam = url.searchParams.get('owner')?.trim();
    const executorParam = url.searchParams.get('executor')?.trim();
    if (walletParam && !isAddress(walletParam)) return sendJson(res, 400, { error: 'Invalid wallet address' });
    if (ownerParam && !isAddress(ownerParam)) return sendJson(res, 400, { error: 'Invalid owner address' });
    if (executorParam && !isAddress(executorParam)) return sendJson(res, 400, { error: 'Invalid executor address' });
    const forceRefresh = url.searchParams.get('refresh') === '1';

    const chains: SupportedOnchainChain[] = ['arbitrum', 'base'];
    const settled = await Promise.allSettled(
      chains.map(async (chain) => {
        const hist = await fetchMyOnchainHistory({
          chain,
          lookbackHours,
          executionWallet: walletParam ? getAddress(walletParam) : undefined,
          ownerWallet: ownerParam ? getAddress(ownerParam) : undefined,
          currentExecutor: executorParam ? getAddress(executorParam) : undefined,
          forceRefresh,
        });
        const attempts = await fetchWalletAttemptsAndTakers({
          chain,
          executionWallet: hist.addresses.executionWallet,
          fromBlock: BigInt(hist.fromBlock),
          latestBlock: BigInt(hist.latestBlock),
          avgBlockMs: hist.avgBlockMs,
          ethPriceUsd: hist.ethPriceUsd,
          maxTxs: 20,
          forceRefresh,
        }).catch(() => []);
        return { hist, attempts };
      }),
    );

    const rows: Record<string, unknown>[] = [];
    const errors: Record<string, string> = {};
    const byChain: Record<
      string,
      {
        executedCount: number;
        missedCount: number;
        revertedCount: number;
        totalGrossUsd: number;
        totalGasUsd: number;
        totalNetUsd: number;
        txCount: number;
        ethBalance: string;
        latestBlock: string;
        rpcUsed: string;
      }
    > = {};
    let totalGrossUsd = 0;
    let totalGasUsd = 0;
    let totalNetUsd = 0;
    let totalWins = 0;
    let totalMissed = 0;
    let totalReverted = 0;
    let totalTxCount = 0;
    const takerCounts = new Map<
      string,
      { operator: string; contractLabel: string; count: number; explorerOperatorUrl: string; chain: string }
    >();

    settled.forEach((resItem, idx) => {
      const chain = chains[idx]!;
      if (resItem.status === 'rejected') {
        errors[chain] = (resItem.reason as Error)?.message ?? 'RPC fetch failed';
        return;
      }
      const { hist: d, attempts } = resItem.value;
      const seenHashes = new Set<string>();
      let chainWins = 0;
      let chainMissed = 0;
      let chainReverted = 0;
      let chainGross = 0;
      let chainGas = 0;
      let chainNet = 0;

      // 1. Add confirmed Executed winning trades (exact profit amounts & USD)
      for (const t of d.trades) {
        const hLc = t.txHash.toLowerCase();
        seenHashes.add(hLc);
        chainWins++;
        chainGross += t.grossUsd;
        chainGas += t.gasUsd;
        chainNet += t.netUsd;
        rows.push({
          time: t.timestamp ?? '',
          block: t.blockNumber,
          chain,
          status: 'included',
          outcome: 'won',
          revert: '',
          revertDetail: '',
          strategy: t.strategy,
          flashSource: t.flashSource,
          route: t.route || `${t.strategy} (${t.profitTokenSymbol})`,
          profitToken: t.profitTokenSymbol,
          profitAmount: t.profitAmount,
          grossUsd: t.grossUsd,
          gasUsd: t.gasUsd,
          netUsd: t.netUsd,
          gasUsed: t.gasUsed,
          gasGwei: t.gasGwei,
          tx: t.txHash,
          explorerUrl: t.explorerUrl,
          takenBy: null,
          source: 'onchain',
        });
      }

      // 2. Merge missed & reverted wallet attempts (and any winning tx not yet in Executed logs)
      for (const a of attempts) {
        const hLc = a.txHash.toLowerCase();
        if (seenHashes.has(hLc)) continue;
        seenHashes.add(hLc);

        if (a.status === 'won') {
          chainWins++;
        } else if (a.status === 'missed') {
          chainMissed++;
        } else {
          chainReverted++;
        }
        chainGross += a.grossUsd;
        chainGas += a.gasUsd;
        chainNet += a.netUsd;

        if (a.takenBy) {
          const key = `${chain}:${a.takenBy.operator.toLowerCase()}`;
          const prev = takerCounts.get(key);
          if (prev) prev.count++;
          else {
            takerCounts.set(key, {
              operator: a.takenBy.operator,
              contractLabel: a.takenBy.contractLabel,
              count: 1,
              explorerOperatorUrl: a.takenBy.explorerOperatorUrl,
              chain,
            });
          }
        }

        rows.push({
          time: a.timestamp ?? '',
          block: a.blockNumber,
          txIndex: a.txIndex,
          chain,
          status: 'included',
          outcome: a.status,
          revert: a.revertReason,
          revertDetail: a.revertDetail,
          strategy: a.strategy,
          flashSource: a.flashSource,
          route: a.route,
          profitToken: a.profitTokenSymbol,
          profitAmount: a.profitAmount,
          grossUsd: a.grossUsd,
          gasUsd: a.gasUsd,
          netUsd: a.netUsd,
          gasUsed: a.gasUsed,
          gasGwei: a.gasGwei,
          tx: a.txHash,
          explorerUrl: a.explorerUrl,
          takenBy: a.takenBy,
          source: 'onchain',
        });
      }

      byChain[chain] = {
        executedCount: chainWins,
        missedCount: chainMissed,
        revertedCount: chainReverted,
        totalGrossUsd: chainGross,
        totalGasUsd: chainGas,
        totalNetUsd: chainNet,
        txCount: d.executionWallet.txCount,
        ethBalance: d.executionWallet.ethBalance,
        latestBlock: d.latestBlock,
        rpcUsed: d.rpcUsed,
      };
      totalGrossUsd += chainGross;
      totalGasUsd += chainGas;
      totalNetUsd += chainNet;
      totalWins += chainWins;
      totalMissed += chainMissed;
      totalReverted += chainReverted;
      totalTxCount += d.executionWallet.txCount;
    });

    rows.sort((a, b) => {
      const ta = String(a.time || '');
      const tb = String(b.time || '');
      if (ta && tb && ta !== tb) return ta.localeCompare(tb);
      return Number(BigInt(String(a.block || '0')) - BigInt(String(b.block || '0')));
    });

    const attemptsCount = totalWins + totalMissed + totalReverted;
    const topTaker = [...takerCounts.values()].sort((a, b) => b.count - a.count)[0] ?? null;

    return sendJson(res, 200, {
      fetchedAt: new Date().toISOString(),
      lookbackHours,
      summary: {
        executedCount: totalWins,
        missedCount: totalMissed,
        revertedCount: totalReverted,
        attemptsCount,
        winRatePct: attemptsCount > 0 ? (totalWins / attemptsCount) * 100 : 0,
        totalGrossUsd,
        totalGasUsd,
        totalNetUsd,
        lifetimeTxCount: totalTxCount,
        topTaker,
      },
      byChain,
      errors,
      rows,
    });
  }

  if (url.pathname === '/api/onchain/rivals' && req.method === 'GET') {
    const chainParam = url.searchParams.get('chain') ?? 'arbitrum';
    if (chainParam !== 'arbitrum' && chainParam !== 'base') {
      return sendJson(res, 400, { error: 'Chain must be arbitrum or base' });
    }
    const minRaw = Number(url.searchParams.get('minutes') ?? '5');
    const lookbackMinutes = Number.isFinite(minRaw) ? Math.max(1, Math.min(30, minRaw)) : 5;
    const walletParam = url.searchParams.get('wallet')?.trim();
    const executorParam = url.searchParams.get('executor')?.trim();
    if (walletParam && !isAddress(walletParam)) return sendJson(res, 400, { error: 'Invalid wallet address' });
    if (executorParam && !isAddress(executorParam)) return sendJson(res, 400, { error: 'Invalid executor address' });
    const forceRefresh = url.searchParams.get('refresh') === '1';
    try {
      const data = await fetchRivalOnchainActivity({
        chain: chainParam as SupportedOnchainChain,
        lookbackMinutes,
        ourWallets: walletParam ? [getAddress(walletParam)] : undefined,
        ourExecutors: executorParam ? [getAddress(executorParam)] : undefined,
        forceRefresh,
      });
      return sendJson(res, 200, data);
    } catch (e) {
      return sendJson(res, 502, { error: `Rival scan failed: ${(e as Error).message}` });
    }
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
  console.log(`Arbitron dashboard listening on http://${HOST}:${PORT}`);
});
