/**
 * viem client construction, tiered RPC routing (critical / scan / background),
 * Multicall3 batching, and primary-first failover with Alchemy CU budget awareness.
 *
 * Routing contract:
 *  - `critical`: pre-send simulation (`eth_call`, `eth_estimateGas`, `eth_simulateV1`) and tx send
 *    (`eth_sendRawTransaction`). Always tries the primary (main / Alchemy) node first — even when
 *    the daily CU budget is spent — unless the primary is in its 60-second cooldown after 2
 *    consecutive node failures.
 *  - `scan`: price quotes, route checks, and feed reads. Uses the main node while daily CU budget
 *    remains (and primary is healthy), then shifts automatically to free public nodes until 00:00 UTC.
 *  - `background`: pool watcher, 3-way/drift reconciles, pool safety checks, oracle/flash refreshes,
 *    race meter, and liquidations. Always uses free public nodes first so background polling never
 *    burns the main node's monthly CU allowance.
 */
import httpMod from 'node:http';
import httpsMod from 'node:https';
import {
  createPublicClient,
  custom,
  fallback,
  http,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
} from 'viem';
import { arbitrum, avalanche, base, optimism, polygon } from 'viem/chains';
import type { ChainKey } from '../config/types.js';
import type { Logger } from '../utils/logger.js';
import type { RpcBudgetTracker, RpcTier } from './rpcBudget.js';

export const VIEM_CHAINS: Record<ChainKey, Chain> = { base, arbitrum, polygon, optimism, avalanche };

/** Official free sequencer HTTP RPC endpoints that accept eth_sendRawTransaction directly. */
export const SEQUENCER_TX_URLS: Partial<Record<ChainKey, string>> = {
  arbitrum: 'https://arb1.arbitrum.io/rpc',
  base: 'https://mainnet.base.org',
  optimism: 'https://mainnet.optimism.io',
};

/** Built-in free public HTTP RPCs used as fallback / background pool when only 1 main URL is set. */
export const DEFAULT_PUBLIC_RPC_URLS: Record<ChainKey, readonly string[]> = {
  arbitrum: [
    'https://arb1.arbitrum.io/rpc',
    'https://arbitrum-one-rpc.publicnode.com',
    'https://1rpc.io/arb',
    'https://arbitrum.drpc.org',
  ],
  base: [
    'https://mainnet.base.org',
    'https://base-rpc.publicnode.com',
    'https://1rpc.io/base',
    'https://base.drpc.org',
  ],
  optimism: [
    'https://mainnet.optimism.io',
    'https://optimism-rpc.publicnode.com',
    'https://1rpc.io/op',
  ],
  polygon: [
    'https://polygon-bor-rpc.publicnode.com',
    'https://1rpc.io/matic',
  ],
  avalanche: [
    'https://avalanche-c-chain-rpc.publicnode.com',
    'https://1rpc.io/avax/c',
  ],
};

/** Built-in free public WebSocket feeds so background newHeads/logs never burn paid Alchemy CUs. */
export const DEFAULT_PUBLIC_WS_URLS: Record<ChainKey, readonly string[]> = {
  arbitrum: [
    'wss://arbitrum-one-rpc.publicnode.com',
    'wss://arbitrum.gateway.tenderly.co',
  ],
  base: [
    'wss://base-rpc.publicnode.com',
    'wss://base.gateway.tenderly.co',
  ],
  optimism: [
    'wss://optimism-rpc.publicnode.com',
  ],
  polygon: [
    'wss://polygon-bor-rpc.publicnode.com',
  ],
  avalanche: [
    'wss://avalanche-c-chain-rpc.publicnode.com',
  ],
};

const METERED_PROVIDER_RE =
  /(?:^|[./])(alchemy\.com|alchemyapi\.io|infura\.io|quiknode\.pro|chainstack\.com|nodereal\.io|blastapi\.io)(?:[:/]|$)/i;

/** True if a URL points to a paid CU-metered RPC provider (Alchemy, Infura, QuickNode, etc.). */
export function isMeteredProviderUrl(url: string): boolean {
  return METERED_PROVIDER_RE.test(url);
}

function normalizeUrl(u: string): string {
  return u.replace(/\/+$/, '').toLowerCase();
}

function isLocalUrl(u: string): boolean {
  return /^(?:https?|wss?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?::\d+)?/i.test(u);
}

/**
 * Selects WebSocket URLs for ChainWatcher & optional RaceMeter swap stream.
 *
 * By default (`allowMeteredWs = false`), paid/metered WebSockets (Alchemy, Infura, QuickNode)
 * are stripped from background `newHeads`/`logs` streaming — because a single Alchemy WSS on
 * Base/Arbitrum burns 50-150+ CU/s untracked by HTTP budgets — and seamlessly replaced with
 * free public WebSockets (`publicnode.com`, `drpc.org`).
 */
export function selectWatcherWsUrls(
  chain: ChainKey,
  configuredWsUrls: readonly string[],
  opts?: { allowMeteredWs?: boolean; includeDefaultPublic?: boolean },
): { wsUrls: string[]; strippedMetered: number; raceSwapWs?: string } {
  const allowMetered = opts?.allowMeteredWs ?? false;
  const includePublic = opts?.includeDefaultPublic ?? true;

  const kept: string[] = [];
  const seen = new Set<string>();
  let strippedMetered = 0;

  for (const u of configuredWsUrls) {
    if (!allowMetered && isMeteredProviderUrl(u)) {
      strippedMetered++;
      continue;
    }
    const k = normalizeUrl(u);
    if (!seen.has(k)) {
      seen.add(k);
      kept.push(u);
    }
  }

  // Top up with the chain's free public WS feeds (deduplicated) so both Base and Arbitrum
  // always race multiple independent WebSockets in parallel ("first copy wins") at 0 Alchemy CUs.
  const hasLocal = configuredWsUrls.some((u) => isLocalUrl(u));
  if (includePublic && !hasLocal && (configuredWsUrls.length > 0 || strippedMetered > 0)) {
    for (const u of DEFAULT_PUBLIC_WS_URLS[chain] ?? []) {
      const k = normalizeUrl(u);
      if (!seen.has(k)) {
        seen.add(k);
        kept.push(u);
      }
    }
  }

  // Never run the chain-wide `race-swaps` firehose on a metered WebSocket.
  const freeWs = kept.filter((u) => !isMeteredProviderUrl(u));
  const raceSwapWs = freeWs.length > 0 ? freeWs[freeWs.length - 1] : undefined;

  return { wsUrls: kept, strippedMetered, raceSwapWs };
}

/** Deduplicates user HTTP RPCs and appends the chain's official free sequencer RPC for tx fan-out. */
export function mergeTxUrls(chain: ChainKey, urls: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (u: string | undefined) => {
    if (!u) return;
    const key = normalizeUrl(u);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(u);
  };
  for (const u of urls) add(u);
  add(SEQUENCER_TX_URLS[chain]);
  return out;
}

/**
 * Splits configured HTTP RPC URLs into:
 *  - `primaryUrl`: first URL (e.g. Alchemy)
 *  - `publicUrls`: remaining user URLs, optionally topped up with free public RPCs for the chain
 *    (skipped when `primaryUrl` is localhost / Anvil so local tests stay isolated).
 */
export function splitRpcUrls(
  chain: ChainKey,
  urls: readonly string[],
  includeDefaultPublic = true,
): { primaryUrl: string; publicUrls: string[] } {
  if (urls.length === 0) throw new Error(`no RPC URLs for ${chain}`);
  const primaryUrl = urls[0]!;
  const primaryKey = normalizeUrl(primaryUrl);
  const seen = new Set<string>([primaryKey]);
  const publicUrls: string[] = [];
  const add = (u: string) => {
    const k = normalizeUrl(u);
    if (seen.has(k)) return;
    seen.add(k);
    publicUrls.push(u);
  };
  for (const u of urls.slice(1)) add(u);
  if (includeDefaultPublic && !isLocalUrl(primaryUrl)) {
    for (const u of DEFAULT_PUBLIC_RPC_URLS[chain] ?? []) add(u);
  }
  return { primaryUrl, publicUrls };
}

/**
 * Distinguishes deterministic EVM / tx rejections (the node answered cleanly!) from actual
 * provider / network / rate-limit failures that should count toward the 2-failure cooldown.
 */
export function isDeterministicRpcError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: number; message?: string; shortMessage?: string; details?: string; cause?: unknown };
  const code = e.code;
  // Standard JSON-RPC execution revert code (3) or invalid params (-32602)
  if (code === 3 || code === -32602) return true;
  const text = `${e.message ?? ''} ${e.shortMessage ?? ''} ${e.details ?? ''}`.toLowerCase();
  if (
    /execution reverted|revert|out of gas|intrinsic gas too low|insufficient funds|nonce too low|already known|replacement transaction underpriced|max fee per gas less than block base fee/.test(
      text,
    )
  ) {
    return true;
  }
  if (e.cause && e.cause !== err) return isDeterministicRpcError(e.cause);
  return false;
}

export interface RpcRequestError extends Error {
  code?: number;
  data?: unknown;
  status?: number;
}

/** Raw JSON-RPC POST against one HTTP URL. */
export async function jsonRpcPost(
  url: string,
  method: string,
  params: unknown,
  timeoutMs = 3_500,
): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params ?? [] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} from RPC`) as RpcRequestError;
    err.status = res.status;
    throw err;
  }
  const body = (await res.json()) as {
    result?: unknown;
    error?: { code?: number; message?: string; data?: unknown };
  };
  if (body.error) {
    const err = new Error(body.error.message ?? `${method} failed`) as RpcRequestError;
    err.code = body.error.code;
    err.data = body.error.data;
    throw err;
  }
  return body.result;
}

export type RpcPostFn = (url: string, method: string, params: unknown, timeoutMs: number) => Promise<unknown>;

export interface TieredTransportOptions {
  primaryUrl: string;
  publicUrls: readonly string[];
  tier: RpcTier;
  budget?: RpcBudgetTracker;
  timeoutMs?: number;
  logger?: Logger;
  /** Injectable for unit tests. Defaults to `jsonRpcPost`. */
  post?: RpcPostFn;
}

/**
 * Builds a viem transport enforcing:
 *  1. Primary-first for `critical` (always) and `scan` (while daily budget remains).
 *  2. 2 consecutive primary node failures -> 60s cooldown on public nodes, then retries primary.
 *  3. Public-nodes-first for `background` (never burns primary CUs during normal operation).
 *  4. Accurate CU accounting on `budget` for every call executed on the primary node.
 */
export function makeTieredTransport(opts: TieredTransportOptions): Transport {
  const timeoutMs = opts.timeoutMs ?? 3_500;
  const post = opts.post ?? jsonRpcPost;
  let rrCursor = 0;

  const nextPublicOrder = (): string[] => {
    const list = opts.publicUrls;
    if (list.length <= 1) return [...list];
    const start = rrCursor++ % list.length;
    return [...list.slice(start), ...list.slice(0, start)];
  };

  return custom({
    async request({ method, params }: { method: string; params?: unknown }) {
      const hasPublic = opts.publicUrls.length > 0;
      const tryPrimaryFirst = !hasPublic || (opts.budget ? opts.budget.shouldTryPrimaryFirst(opts.tier) : opts.tier !== 'background');

      const candidates: { url: string; target: 'main' | 'public' }[] = [];
      if (tryPrimaryFirst) {
        candidates.push({ url: opts.primaryUrl, target: 'main' });
        for (const u of nextPublicOrder()) candidates.push({ url: u, target: 'public' });
      } else {
        for (const u of nextPublicOrder()) candidates.push({ url: u, target: 'public' });
        // Last-resort primary fallback if every public node is unreachable:
        //  - critical: always allowed
        //  - scan/background: only if daily budget is NOT exhausted (so Alchemy can't run out)
        const allowLastResortMain =
          opts.tier === 'critical' || (opts.budget ? !opts.budget.isDailyBudgetExhausted() : opts.tier === 'scan');
        if (allowLastResortMain && (!opts.budget || !opts.budget.isPrimaryInCooldown())) {
          candidates.push({ url: opts.primaryUrl, target: 'main' });
        }
      }

      let lastErr: unknown;
      for (const c of candidates) {
        try {
          const result = await post(c.url, method, params, timeoutMs);
          if (c.target === 'main') {
            opts.budget?.recordPrimarySuccess();
            opts.budget?.recordCall({ method, target: 'main', tier: opts.tier });
          } else {
            opts.budget?.recordCall({ method, target: 'public', tier: opts.tier });
          }
          return result;
        } catch (err) {
          if (isDeterministicRpcError(err)) {
            // Node answered cleanly with an EVM revert / tx validation error: count CU and don't fail over.
            if (c.target === 'main') {
              opts.budget?.recordPrimarySuccess();
              opts.budget?.recordCall({ method, target: 'main', tier: opts.tier });
            } else {
              opts.budget?.recordCall({ method, target: 'public', tier: opts.tier });
            }
            throw err;
          }
          lastErr = err;
          if (c.target === 'main' && opts.budget) {
            const tripped = opts.budget.recordPrimaryFailure();
            if (tripped) {
              opts.logger?.warn(
                { tier: opts.tier, cooldownSec: Math.round(opts.budget.failoverCooldownMs / 1000) },
                'main node failed twice in a row; using public nodes for 60s before retrying',
              );
            }
          }
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr ?? `RPC ${method} failed`));
    },
  }, { retryCount: 0 });
}

export interface TieredClientSet {
  /** Pre-send checks (eth_call / eth_estimateGas) & nonces: ALWAYS tries main node first. */
  critical: PublicClient;
  /** Price scanning / quotes with Multicall3 batching: main node while daily budget left, else public nodes. */
  scan: PublicClient;
  /** Background watchers, drift checks, safety checks, liquidations: free public nodes first + Multicall3 batching. */
  background: PublicClient;
  primaryUrl: string;
  publicUrls: string[];
}

export function makeTieredClients(opts: {
  chain: ChainKey;
  urls: readonly string[];
  budget?: RpcBudgetTracker;
  includeDefaultPublic?: boolean;
  criticalTimeoutMs?: number;
  scanTimeoutMs?: number;
  backgroundTimeoutMs?: number;
  multicallBatch?: boolean;
  logger?: Logger;
  post?: RpcPostFn;
}): TieredClientSet {
  const { primaryUrl, publicUrls } = splitRpcUrls(opts.chain, opts.urls, opts.includeDefaultPublic ?? true);
  const viemChain = VIEM_CHAINS[opts.chain];
  const mcBatch = opts.multicallBatch === false ? undefined : { multicall: { batchSize: 1024, wait: 10 } };

  const critical = createPublicClient({
    chain: viemChain,
    cacheTime: 0,
    transport: makeTieredTransport({
      primaryUrl,
      publicUrls,
      tier: 'critical',
      budget: opts.budget,
      timeoutMs: opts.criticalTimeoutMs ?? 3_500,
      logger: opts.logger,
      post: opts.post,
    }),
    batch: mcBatch,
  }) as PublicClient;

  const scan = createPublicClient({
    chain: viemChain,
    transport: makeTieredTransport({
      primaryUrl,
      publicUrls,
      tier: 'scan',
      budget: opts.budget,
      timeoutMs: opts.scanTimeoutMs ?? 4_000,
      logger: opts.logger,
      post: opts.post,
    }),
    batch: mcBatch,
  }) as PublicClient;

  const background = createPublicClient({
    chain: viemChain,
    transport: makeTieredTransport({
      primaryUrl,
      publicUrls,
      tier: 'background',
      budget: opts.budget,
      timeoutMs: opts.backgroundTimeoutMs ?? 8_000,
      logger: opts.logger,
      post: opts.post,
    }),
    batch: mcBatch,
  }) as PublicClient;

  return { critical, scan, background, primaryUrl, publicUrls };
}

export function makePublicClient(
  chain: ChainKey,
  urls: readonly string[],
  timeoutMs = 2_500,
  opts?: { rank?: boolean; multicallBatch?: boolean },
): PublicClient {
  if (urls.length === 0) throw new Error(`no RPC URLs for ${chain}`);
  const rank =
    opts?.rank && urls.length > 1
      ? { interval: 15_000, sampleCount: 5, timeout: Math.min(timeoutMs, 1_500) }
      : false;
  return createPublicClient({
    chain: VIEM_CHAINS[chain],
    transport: fallback(
      urls.map((u) => http(u, { timeout: timeoutMs, retryCount: 0, batch: false })),
      { rank, retryCount: 1 },
    ),
    batch: opts?.multicallBatch === false ? undefined : { multicall: { batchSize: 1024, wait: 10 } },
  }) as PublicClient;
}

/**
 * Background client for reconcile, race meter, price/flash refreshes, and liquidation scans.
 * Rotates secondary free RPCs ahead of the primary so background traffic does not trip rate
 * limits on the latency-critical trading endpoint.
 */
export function makeBackgroundClient(chain: ChainKey, urls: readonly string[], timeoutMs = 8_000): PublicClient {
  if (urls.length === 0) throw new Error(`no RPC URLs for ${chain}`);
  const rotated = urls.length > 1 ? [...urls.slice(1), urls[0]!] : [...urls];
  return makePublicClient(chain, rotated, timeoutMs, { rank: false, multicallBatch: true });
}

/**
 * Persistent TCP+TLS keep-alive agents for latency-critical tx broadcast and warmer pings.
 * Node's global `fetch` (undici) drops idle sockets after 4 s by default, causing 100-180 ms
 * cold TLS handshakes on trades after short quiet stretches. Dedicated keepAlive agents with
 * TCP_NODELAY keep sequencer sockets warm across requests with zero extra dependencies.
 */
const TX_HTTP_AGENT = new httpMod.Agent({ keepAlive: true, keepAliveMsecs: 10_000, maxSockets: 16, scheduling: 'lifo' });
const TX_HTTPS_AGENT = new httpsMod.Agent({ keepAlive: true, keepAliveMsecs: 10_000, maxSockets: 16, scheduling: 'lifo' });

function postKeepAlive(url: string, bodyStr: string, timeoutMs: number): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? httpsMod : httpMod;
    const req = mod.request(
      {
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        agent: isHttps ? TX_HTTPS_AGENT : TX_HTTP_AGENT,
        timeout: timeoutMs,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(bodyStr),
          connection: 'keep-alive',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
      },
    );
    req.on('socket', (sock) => sock.setNoDelay?.(true));
    req.on('timeout', () => req.destroy(new Error(`RPC request timed out after ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end(bodyStr);
  });
}

/** Raw eth_sendRawTransaction against one URL over a warm keep-alive TCP+TLS socket. */
export async function sendRawTransaction(url: string, rawTx: Hex, timeoutMs = 2_500): Promise<Hex> {
  const payload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [rawTx] });
  const { status, text } = await postKeepAlive(url, payload, timeoutMs);
  let body: { result?: Hex; error?: { message?: string } };
  try {
    body = JSON.parse(text) as { result?: Hex; error?: { message?: string } };
  } catch {
    throw new Error(`eth_sendRawTransaction: invalid JSON (HTTP ${status})`);
  }
  if (body.error) throw new Error(body.error.message ?? 'eth_sendRawTransaction failed');
  if (!body.result) throw new Error(`eth_sendRawTransaction: empty result (HTTP ${status})`);
  return body.result;
}

/**
 * Periodically sends a tiny `eth_chainId` ping over the same keep-alive agent used by
 * `sendRawTransaction` so TCP+TLS sockets to free sequencer/public endpoints stay hot
 * (eliminating 100-180 ms cold handshakes). Only pass free public/sequencer URLs.
 */
export function startSequencerWarmer(
  urls: readonly string[],
  intervalMs = 10_000,
  pingFn?: (url: string) => Promise<void>,
): () => void {
  const unique = [...new Set(urls.filter(Boolean))];
  if (unique.length === 0 || intervalMs <= 0) return () => undefined;
  const ping =
    pingFn ??
    (async (url: string) => {
      await postKeepAlive(url, '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}', 2_000);
    });
  const tick = () => {
    for (const u of unique) void ping(u).catch(() => undefined);
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Primary-first transaction broadcast (`critical` tier):
 *  - Always tries the main node (Alchemy) first even when the daily CU share is used up,
 *    unless the main node is currently in its 60-second failure cooldown.
 *  - If the main node fails twice in a row, trips the 60s cooldown and routes sends through
 *    the free public / sequencer endpoints until the cooldown expires.
 */
export async function sendRawTransactionTiered(opts: {
  primaryUrl: string;
  publicUrls: readonly string[];
  rawTx: Hex;
  budget?: RpcBudgetTracker;
  timeoutMs?: number;
  logger?: Logger;
  sendFn?: (url: string, rawTx: Hex, timeoutMs: number) => Promise<Hex>;
}): Promise<Hex> {
  const sendFn = opts.sendFn ?? sendRawTransaction;
  const timeoutMs = opts.timeoutMs ?? 2_500;
  const hasPublic = opts.publicUrls.length > 0;
  const tryPrimary = !hasPublic || !opts.budget?.isPrimaryInCooldown();

  if (tryPrimary) {
    try {
      const hash = await sendFn(opts.primaryUrl, opts.rawTx, timeoutMs);
      opts.budget?.recordPrimarySuccess();
      opts.budget?.recordCall({ method: 'eth_sendRawTransaction', target: 'main', tier: 'critical' });
      return hash;
    } catch (err) {
      if (isDeterministicRpcError(err)) {
        opts.budget?.recordPrimarySuccess();
        opts.budget?.recordCall({ method: 'eth_sendRawTransaction', target: 'main', tier: 'critical' });
        throw err;
      }
      const tripped = opts.budget?.recordPrimaryFailure();
      if (tripped) {
        opts.logger?.warn(
          { cooldownSec: Math.round((opts.budget?.failoverCooldownMs ?? 60_000) / 1000) },
          'main node failed twice on send; using public nodes for 60s before retrying',
        );
      }
      if (!hasPublic) throw err;
    }
  }

  const hash = await Promise.any(opts.publicUrls.map((u) => sendFn(u, opts.rawTx, timeoutMs)));
  opts.budget?.recordCall({ method: 'eth_sendRawTransaction', target: 'public', tier: 'critical' });
  return hash;
}
