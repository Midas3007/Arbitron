/**
 * Live on-chain history & rival arbitrage scanner for the Arbitron dashboard.
 *
 * Reads directly from free public JSON-RPC endpoints (never burning paid Alchemy CU budgets
 * and never requiring third-party explorer API keys). Supports both Arbitrum One and Base:
 *
 *  - `fetchMyOnchainHistory`:
 *      Single Multicall3 snapshot of execution wallet, owner wallet (ETH + ERC-20 token balances
 *      priced via Aave V3 oracle), and UnifiedExecutor status (`owner`, `paused`, `isOperator`),
 *      plus chunked `eth_getLogs` scans of `Executed` and `TopUp` events across current & previous
 *      deployed Arbitron executors, enriched with L2+L1 gas costs and decoded `execute()` routes.
 *
 *  - `fetchRivalOnchainActivity`:
 *      Scans recent blocks for multi-pool DEX swap transactions (Uniswap V2/V3, PancakeSwap V3,
 *      Aerodrome V2, Slipstream), resolves unknown pool tokens in one Multicall3 batch, applies
 *      the exact `RaceMeter` atomic-arb detector (`decodeSwap` -> `netFlows` -> `arbGross`),
 *      fetches receipts to attribute every fill to its operator EOA + contract, and builds a
 *      live head-to-head leaderboard comparing Arbitron against on-chain rivals.
 */
import {
  decodeEventLog,
  formatGwei,
  formatUnits,
  getAddress,
  isAddress,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { CHAINS } from '../config/chains.js';
import { TOKENS } from '../config/registry/tokens.js';
import { getProtocols } from '../config/registry/venues.js';
import type { TokenInfo } from '../config/types.js';
import { UNIFIED_EXECUTOR_ABI } from './executorAbi.js';
import { decodeExecute, FLASH_SOURCE, STRATEGY, VENUE } from './planCodec.js';
import { makePublicClient } from './rpc.js';
import { arbGross, decodeSwap, netFlows, SWAP_TOPIC, type PoolDelta } from '../monitoring/raceMeter.js';

export type SupportedOnchainChain = 'arbitrum' | 'base';

export interface DeploymentConfig {
  currentExecutor: Address;
  previousExecutors: readonly Address[];
  executionWallet: Address;
  ownerWallet: Address;
}

/**
 * Default deployed Arbitron contracts & wallets (from docs/DEPLOYMENTS.md).
 * Can be overridden by environment variables or dashboard query params.
 */
export const DEFAULT_DEPLOYMENTS: Record<SupportedOnchainChain, DeploymentConfig> = {
  arbitrum: {
    currentExecutor: getAddress('0x72765a54A13D1c964A82Bd2424Ec080CBE072DE3'),
    previousExecutors: [
      getAddress('0x27e6F69C66AEC1295F4Cbcc2A0d841b5C1f6844c'),
      getAddress('0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade'),
    ],
    executionWallet: getAddress('0xcfC2153becD980dd995278F3555f97Dd1F2a85C7'),
    ownerWallet: getAddress('0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87'),
  },
  base: {
    currentExecutor: getAddress('0x72765a54A13D1c964A82Bd2424Ec080CBE072DE3'),
    previousExecutors: [
      getAddress('0x27e6F69C66AEC1295F4Cbcc2A0d841b5C1f6844c'),
      getAddress('0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade'),
    ],
    executionWallet: getAddress('0xcfC2153becD980dd995278F3555f97Dd1F2a85C7'),
    ownerWallet: getAddress('0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87'),
  },
};

export function resolveDeploymentDefaults(chain: SupportedOnchainChain): DeploymentConfig {
  const base = DEFAULT_DEPLOYMENTS[chain];
  const envPrefix = chain === 'arbitrum' ? 'ARBITRUM' : 'BASE';
  const pickAddr = (envName: string, fallback: Address): Address => {
    const raw = process.env[envName]?.trim();
    return raw && isAddress(raw) ? getAddress(raw) : fallback;
  };
  const currentExecutor = pickAddr(`${envPrefix}_EXECUTOR_ADDRESS`, base.currentExecutor);
  const executionWallet = pickAddr(`${envPrefix}_EXECUTION_WALLET`, base.executionWallet);
  const ownerWallet = pickAddr('OWNER_WALLET', base.ownerWallet);
  const prevSet = new Set<string>([
    ...base.previousExecutors.map((a) => a.toLowerCase()),
    base.currentExecutor.toLowerCase(),
  ]);
  prevSet.delete(currentExecutor.toLowerCase());
  return {
    currentExecutor,
    previousExecutors: [...prevSet].map((a) => getAddress(a)),
    executionWallet,
    ownerWallet,
  };
}

/**
 * Public-first RPC ordering for dashboard queries (never burns paid Alchemy CU allowance).
 * Tuned from live RPC benchmarks:
 *  - Arbitrum: arb1.arbitrum.io/rpc allows 1,000+ block swap scans & 2M+ block single-address logs
 *    (PublicNode Arbitrum restricts archive eth_getLogs behind a paid token).
 *  - Base: PublicNode allows 50,000-block contract-filtered logs in ~50ms, while dRPC / 1RPC
 *    allow fast unfiltered swap-topic scans (100 / 50 blocks per chunk).
 */
export function publicDashboardRpcUrls(
  chain: SupportedOnchainChain,
  purpose: 'state' | 'contract-logs' | 'swap-logs' = 'state',
): string[] {
  if (chain === 'arbitrum') {
    return [
      'https://arb1.arbitrum.io/rpc',
      'https://arbitrum.drpc.org',
      'https://1rpc.io/arb',
      'https://arbitrum-one-rpc.publicnode.com',
    ];
  }
  if (purpose === 'swap-logs') {
    return [
      'https://base.drpc.org',
      'https://1rpc.io/base',
      'https://mainnet.base.org',
    ];
  }
  return [
    'https://base-rpc.publicnode.com',
    'https://base.drpc.org',
    'https://mainnet.base.org',
    'https://1rpc.io/base',
  ];
}

const EXECUTED_TOPIC = keccak256(toHex('Executed(uint8,uint8,address,uint256)'));
const TOPUP_TOPIC = keccak256(toHex('TopUp(address,uint256)'));

const ERC20_BALANCE_ABI = parseAbi(['function balanceOf(address) view returns (uint256)']);
const MULTICALL_ETH_ABI = parseAbi(['function getEthBalance(address) view returns (uint256)']);
const AAVE_ORACLE_ABI = parseAbi(['function getAssetPrice(address) view returns (uint256)']);
const POOL_TOKENS_ABI = parseAbi([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
]);

const STRATEGY_LABEL: Record<number, string> = Object.fromEntries(
  Object.entries(STRATEGY).map(([k, v]) => [v, k]),
);
const FLASH_LABEL: Record<number, string> = Object.fromEntries(
  Object.entries(FLASH_SOURCE).map(([k, v]) => [v, k]),
);
const VENUE_LABEL: Record<number, string> = Object.fromEntries(
  Object.entries(VENUE).map(([k, v]) => [v, k]),
);

const USD_STABLE_SYMBOLS = new Set(['USDC', 'USDT', 'USDT0', 'USDC.e', 'USDbC', 'DAI', 'USDe', 'GHO']);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TokenBalanceSnapshot {
  symbol: string;
  address: Address;
  decimals: number;
  balance: string;
  priceUsd: number | null;
  valueUsd: number;
}

export interface MyExecutedTrade {
  blockNumber: string;
  timestamp: string | null;
  txHash: Hex;
  executor: Address;
  strategy: string;
  flashSource: string;
  profitTokenSymbol: string;
  profitTokenAddress: Address;
  profitAmount: string;
  grossUsd: number;
  gasEth: string;
  gasUsd: number;
  netUsd: number;
  gasUsed: string;
  gasGwei: number;
  route: string;
  hopsCount: number;
  explorerUrl: string;
}

export interface MyTopUpEvent {
  blockNumber: string;
  txHash: Hex;
  executor: Address;
  operator: Address;
  amountEth: string;
  amountUsd: number;
  explorerUrl: string;
}

export interface MyOnchainHistoryResponse {
  chain: SupportedOnchainChain;
  chainName: string;
  fetchedAt: string;
  latestBlock: string;
  fromBlock: string;
  lookbackHours: number;
  avgBlockMs: number;
  ethPriceUsd: number;
  rpcUsed: string;
  addresses: {
    currentExecutor: Address;
    scannedExecutors: Address[];
    executionWallet: Address;
    ownerWallet: Address;
  };
  executorStatus: {
    owner: Address | null;
    paused: boolean | null;
    isOperator: boolean | null;
    ethBalance: string;
    ethBalanceUsd: number;
  };
  executionWallet: {
    address: Address;
    ethBalance: string;
    ethBalanceUsd: number;
    txCount: number;
    explorerUrl: string;
  };
  ownerWallet: {
    address: Address;
    ethBalance: string;
    ethBalanceUsd: number;
    tokensUsd: number;
    totalPortfolioUsd: number;
    tokenBalances: TokenBalanceSnapshot[];
    explorerUrl: string;
  };
  summary: {
    executedCount: number;
    totalGrossUsd: number;
    totalGasUsd: number;
    totalNetUsd: number;
    topUpCount: number;
    topUpEth: string;
  };
  trades: MyExecutedTrade[];
  topUps: MyTopUpEvent[];
}

export interface RivalOperatorRow {
  rank: number;
  operator: Address;
  ours: boolean;
  label: string;
  contracts: Address[];
  fills: number;
  sharePct: number;
  grossUsd: number;
  gasUsd: number;
  costPctOfGross: number;
  netUsd: number;
  medianGwei: number;
  lastSeenBlock: string;
  explorerUrl: string;
}

export interface RivalArbFill {
  blockNumber: string;
  timestamp: string | null;
  txHash: Hex;
  operator: Address;
  contract: Address | null;
  ours: boolean;
  actorLabel: string;
  grossUsd: number;
  gasUsd: number;
  netUsd: number;
  gasGwei: number;
  gasUsed: string;
  poolsCount: number;
  gainedTokens: string[];
  explorerUrl: string;
}

export interface RivalOnchainActivityResponse {
  chain: SupportedOnchainChain;
  chainName: string;
  fetchedAt: string;
  latestBlock: string;
  fromBlock: string;
  blocksScanned: number;
  lookbackMinutes: number;
  avgBlockMs: number;
  ethPriceUsd: number;
  rpcUsed: string;
  scanStats: {
    swapLogsScanned: number;
    multiPoolTxs: number;
    confirmedArbs: number;
    receiptsFetched: number;
    truncated: boolean;
  };
  summary: {
    totalArbFills: number;
    ourFills: number;
    rivalFills: number;
    ourSharePct: number;
    topRivalSharePct: number;
    uniqueOperators: number;
    totalGrossUsd: number;
    totalGasUsd: number;
    totalNetUsd: number;
    medianGasGwei: number;
  };
  leaderboard: RivalOperatorRow[];
  fills: RivalArbFill[];
}

// ---------------------------------------------------------------------------
// Raw JSON-RPC helper with automatic fallback + adaptive log chunking
// ---------------------------------------------------------------------------

export interface RawRpcLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex;
  transactionHash: Hex;
  logIndex: Hex;
}

interface RawReceipt {
  transactionHash: Hex;
  blockNumber: Hex;
  status: Hex;
  from: Address;
  to: Address | null;
  gasUsed: Hex;
  effectiveGasPrice: Hex;
  l1Fee?: Hex;
  gasUsedForL1?: Hex;
}

interface RawTx {
  hash: Hex;
  from: Address;
  to: Address | null;
  input: Hex;
}

interface RawBlock {
  number: Hex;
  timestamp: Hex;
}

export type JsonRpcCaller = <T>(method: string, params: unknown[]) => Promise<T>;

async function rpcCallWithFallback<T>(
  urls: readonly string[],
  method: string,
  params: unknown[],
  timeoutMs = 10_000,
): Promise<{ result: T; url: string }> {
  let lastErr: Error | null = null;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status} from ${url}`);
        continue;
      }
      const body = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
      if (body.error) {
        const msg = body.error.message ?? `RPC error ${body.error.code ?? ''}`;
        // Propagate true block-range/result-count errors so chunking shrinks the window;
        // rate-limits / auth restrictions fall over to the next RPC URL.
        const isTrueRangeLimit =
          /query spans|ranges over|exceed maximum block range|limited to 0 -|too many results|query returned more|max block range|log response size exceeded/i.test(
            msg,
          );
        if (isTrueRangeLimit) {
          throw new RangeLimitError(msg);
        }
        lastErr = new Error(msg);
        continue;
      }
      return { result: body.result as T, url };
    } catch (e) {
      if (e instanceof RangeLimitError) throw e;
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
  }
  throw lastErr ?? new Error(`All RPC endpoints failed for ${method}`);
}

export class RangeLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RangeLimitError';
  }
}

export interface ChunkedLogsOptions {
  fromBlock: bigint;
  toBlock: bigint;
  initialChunkSize: bigint;
  minChunkSize?: bigint;
  maxRequests?: number;
  filter: {
    address?: Address | Address[];
    topics?: (Hex | Hex[] | null)[];
  };
  fetchLogs: (fromBlock: bigint, toBlock: bigint, filter: { address?: Address | Address[]; topics?: (Hex | Hex[] | null)[] }) => Promise<RawRpcLog[]>;
}

/**
 * Fetches logs across `[fromBlock, toBlock]` newest-first, automatically halving chunk size
 * whenever a provider rejects a range as too wide or returning too many logs.
 */
export async function getLogsChunked(opts: ChunkedLogsOptions): Promise<{ logs: RawRpcLog[]; requests: number; truncated: boolean }> {
  const minChunk = opts.minChunkSize ?? 25n;
  const maxRequests = opts.maxRequests ?? 24;
  let chunkSize = opts.initialChunkSize;
  let cursorTo = opts.toBlock;
  let requests = 0;
  let truncated = false;
  const allLogs: RawRpcLog[] = [];

  while (cursorTo >= opts.fromBlock) {
    if (requests >= maxRequests) {
      truncated = true;
      break;
    }
    const cursorFrom = cursorTo - chunkSize + 1n > opts.fromBlock ? cursorTo - chunkSize + 1n : opts.fromBlock;
    requests++;
    try {
      const batch = await opts.fetchLogs(cursorFrom, cursorTo, opts.filter);
      allLogs.push(...batch);
      if (cursorFrom === opts.fromBlock) break;
      cursorTo = cursorFrom - 1n;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const isRangeErr = e instanceof RangeLimitError || /range|limit|exceed|too many|10000|query returned more|timeout/i.test(msg);
      if (isRangeErr && chunkSize > minChunk) {
        chunkSize = chunkSize / 2n;
        if (chunkSize < minChunk) chunkSize = minChunk;
        continue;
      }
      // If even minimum chunk failed, skip past this tiny window or rethrow if nothing fetched yet
      if (allLogs.length > 0) {
        truncated = true;
        break;
      }
      throw e;
    }
  }

  return { logs: allLogs, requests, truncated };
}

async function mapPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIdx < items.length) {
      const i = nextIdx++;
      results[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// Caches (pool token pairs + short response TTL)
// ---------------------------------------------------------------------------

const poolTokenCache = new Map<string, [Address, Address] | null>();
const responseCache = new Map<string, { at: number; data: unknown }>();
const RESPONSE_TTL_MS = 15_000;

function getCached<T>(key: string, forceRefresh?: boolean): T | undefined {
  if (forceRefresh) return undefined;
  const hit = responseCache.get(key);
  if (hit && Date.now() - hit.at < RESPONSE_TTL_MS) return hit.data as T;
  return undefined;
}

function setCached(key: string, data: unknown): void {
  responseCache.set(key, { at: Date.now(), data });
  if (responseCache.size > 40) {
    const oldest = responseCache.keys().next().value;
    if (oldest) responseCache.delete(oldest);
  }
}

// ---------------------------------------------------------------------------
// Pricing & block timing helpers
// ---------------------------------------------------------------------------

async function fetchLivePricesUsd(
  chain: SupportedOnchainChain,
  client: PublicClient,
): Promise<{ prices: Map<string, number>; ethPriceUsd: number }> {
  const tokens: readonly TokenInfo[] = TOKENS[chain];
  const oracle = getProtocols(chain).aaveV3?.oracle;
  const prices = new Map<string, number>();

  // Baseline $1 for USD stablecoins so pricing always works even if oracle lacks a bridged stable
  for (const t of tokens) {
    if (USD_STABLE_SYMBOLS.has(t.symbol)) {
      prices.set(t.address.toLowerCase(), 1);
    }
  }

  if (oracle) {
    try {
      const results = await client.multicall({
        allowFailure: true,
        contracts: tokens.map((t) => ({
          address: oracle,
          abi: AAVE_ORACLE_ABI,
          functionName: 'getAssetPrice' as const,
          args: [t.address] as const,
        })),
      });
      for (let i = 0; i < tokens.length; i++) {
        const res = results[i];
        const t = tokens[i]!;
        if (res?.status === 'success' && typeof res.result === 'bigint' && res.result > 0n) {
          prices.set(t.address.toLowerCase(), Number(res.result) / 1e8);
        }
      }
    } catch {
      // Keep baseline prices
    }
  }

  const wethAddr = CHAINS[chain].wrappedNative.toLowerCase();
  const ethPriceUsd = prices.get(wethAddr) ?? 3_000;
  prices.set(wethAddr, ethPriceUsd);
  return { prices, ethPriceUsd };
}

async function estimateChainTiming(
  chain: SupportedOnchainChain,
  rpcUrls: readonly string[],
): Promise<{ latestBlock: bigint; latestTs: number; avgBlockMs: number; rpcUsed: string }> {
  const { result: headBlock, url: rpcUsed } = await rpcCallWithFallback<RawBlock>(
    rpcUrls,
    'eth_getBlockByNumber',
    ['latest', false],
  );
  const latestBlock = BigInt(headBlock.number);
  const latestTs = Number(BigInt(headBlock.timestamp));

  // Measure real block time over a recent sample span so Arbitrum (~250ms) and Base (~2000ms)
  // lookback windows match real wall-clock time accurately.
  const sampleSpan = chain === 'arbitrum' ? 2_000n : 300n;
  const fallbackMs = chain === 'arbitrum' ? 260 : 2_000;
  let avgBlockMs = fallbackMs;
  if (latestBlock > sampleSpan) {
    try {
      const { result: older } = await rpcCallWithFallback<RawBlock>(
        [rpcUsed, ...rpcUrls.filter((u) => u !== rpcUsed)],
        'eth_getBlockByNumber',
        [`0x${(latestBlock - sampleSpan).toString(16)}`, false],
      );
      const olderTs = Number(BigInt(older.timestamp));
      const elapsedMs = (latestTs - olderTs) * 1_000;
      if (elapsedMs > 0) {
        const measured = elapsedMs / Number(sampleSpan);
        if (measured >= 100 && measured <= 10_000) avgBlockMs = Math.round(measured);
      }
    } catch {
      // use fallbackMs
    }
  }
  return { latestBlock, latestTs, avgBlockMs, rpcUsed };
}

function medianNum(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

// ---------------------------------------------------------------------------
// 1. "ME" (Arbitron) On-Chain History & Live Wallet/Executor Snapshot
// ---------------------------------------------------------------------------

export interface FetchMyOnchainOptions {
  chain: SupportedOnchainChain;
  lookbackHours?: number;
  currentExecutor?: Address;
  previousExecutors?: readonly Address[];
  executionWallet?: Address;
  ownerWallet?: Address;
  rpcUrls?: readonly string[];
  forceRefresh?: boolean;
}

export async function fetchMyOnchainHistory(opts: FetchMyOnchainOptions): Promise<MyOnchainHistoryResponse> {
  const chain = opts.chain;
  const defaults = resolveDeploymentDefaults(chain);
  const currentExecutor = opts.currentExecutor ? getAddress(opts.currentExecutor) : defaults.currentExecutor;
  const executionWallet = opts.executionWallet ? getAddress(opts.executionWallet) : defaults.executionWallet;
  const ownerWallet = opts.ownerWallet ? getAddress(opts.ownerWallet) : defaults.ownerWallet;
  const lookbackHours = Math.max(1, Math.min(168, Math.round(opts.lookbackHours ?? 24)));

  const executorSet = new Set<string>([currentExecutor.toLowerCase()]);
  for (const prev of opts.previousExecutors ?? defaults.previousExecutors) {
    executorSet.add(prev.toLowerCase());
  }
  const scannedExecutors = [...executorSet].map((a) => getAddress(a));

  const cacheKey = `me:${chain}:${lookbackHours}:${currentExecutor}:${executionWallet}:${ownerWallet}`;
  const cached = getCached<MyOnchainHistoryResponse>(cacheKey, opts.forceRefresh);
  if (cached) return cached;

  const rpcUrls = opts.rpcUrls && opts.rpcUrls.length > 0 ? [...opts.rpcUrls] : publicDashboardRpcUrls(chain);
  const client = makePublicClient(chain, rpcUrls, 10_000);
  const tokens: readonly TokenInfo[] = TOKENS[chain];
  const tokenByAddr = new Map(tokens.map((t) => [t.address.toLowerCase(), t]));
  const multicall3 = CHAINS[chain].core.multicall3;
  const explorer = CHAINS[chain].explorer;

  const [{ latestBlock, avgBlockMs, rpcUsed }, { prices, ethPriceUsd }] = await Promise.all([
    estimateChainTiming(chain, rpcUrls),
    fetchLivePricesUsd(chain, client),
  ]);

  const orderedRpcs = [rpcUsed, ...rpcUrls.filter((u) => u !== rpcUsed)];

  // 1. Snapshot execution wallet, owner wallet, executor status, and owner token balances in parallel multicalls + txCount
  const [statusMc, tokenMc, txCountHex] = await Promise.all([
    client.multicall({
      allowFailure: true,
      contracts: [
        { address: multicall3, abi: MULTICALL_ETH_ABI, functionName: 'getEthBalance', args: [executionWallet] },
        { address: multicall3, abi: MULTICALL_ETH_ABI, functionName: 'getEthBalance', args: [ownerWallet] },
        { address: multicall3, abi: MULTICALL_ETH_ABI, functionName: 'getEthBalance', args: [currentExecutor] },
        { address: currentExecutor, abi: UNIFIED_EXECUTOR_ABI, functionName: 'owner' },
        { address: currentExecutor, abi: UNIFIED_EXECUTOR_ABI, functionName: 'paused' },
        { address: currentExecutor, abi: UNIFIED_EXECUTOR_ABI, functionName: 'isOperator', args: [executionWallet] },
      ],
    }),
    client.multicall({
      allowFailure: true,
      contracts: tokens.map((t) => ({
        address: t.address,
        abi: ERC20_BALANCE_ABI,
        functionName: 'balanceOf' as const,
        args: [ownerWallet] as const,
      })),
    }),
    rpcCallWithFallback<Hex>(orderedRpcs, 'eth_getTransactionCount', [executionWallet, 'latest'])
      .then((r) => r.result)
      .catch(() => '0x0' as Hex),
  ]);

  const walletEthWei = statusMc[0].status === 'success' ? statusMc[0].result : 0n;
  const ownerEthWei = statusMc[1].status === 'success' ? statusMc[1].result : 0n;
  const execEthWei = statusMc[2].status === 'success' ? statusMc[2].result : 0n;
  const execOwner = statusMc[3].status === 'success' ? getAddress(statusMc[3].result) : null;
  const execPaused = statusMc[4].status === 'success' ? statusMc[4].result : null;
  const execIsOp = statusMc[5].status === 'success' ? statusMc[5].result : null;

  const tokenBalances: TokenBalanceSnapshot[] = [];
  let tokensUsd = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    const res = tokenMc[i];
    const raw = res?.status === 'success' ? res.result : 0n;
    if (raw === 0n) continue;
    const balNum = Number(formatUnits(raw, t.decimals));
    const priceUsd = prices.get(t.address.toLowerCase()) ?? null;
    const valueUsd = priceUsd !== null ? balNum * priceUsd : 0;
    tokensUsd += valueUsd;
    tokenBalances.push({
      symbol: t.symbol,
      address: t.address,
      decimals: t.decimals,
      balance: balNum.toLocaleString('en-US', { maximumFractionDigits: t.decimals <= 6 ? 4 : 6 }),
      priceUsd,
      valueUsd,
    });
  }
  tokenBalances.sort((a, b) => b.valueUsd - a.valueUsd);

  const walletEthNum = Number(formatUnits(walletEthWei, 18));
  const ownerEthNum = Number(formatUnits(ownerEthWei, 18));
  const execEthNum = Number(formatUnits(execEthWei, 18));

  // 2. Scan Executed & TopUp events across all Arbitron executors in the lookback window.
  // Query one executor address per request: arb1.arbitrum.io allows multi-million-block ranges
  // for single-address filters (vs 100k for multi-address), completing 7-day scans in ~150ms.
  const lookbackBlocks = BigInt(Math.max(100, Math.round((lookbackHours * 3_600_000) / avgBlockMs)));
  const fromBlock = latestBlock > lookbackBlocks ? latestBlock - lookbackBlocks : 0n;
  const initialChunkSize = chain === 'arbitrum' ? 2_000_000n : 45_000n;
  const logRpcs = opts.rpcUrls && opts.rpcUrls.length > 0 ? [...opts.rpcUrls] : publicDashboardRpcUrls(chain, 'contract-logs');

  const perExecutorLogs = await Promise.all(
    scannedExecutors.map((execAddr) =>
      getLogsChunked({
        fromBlock,
        toBlock: latestBlock,
        initialChunkSize,
        minChunkSize: 2_000n,
        maxRequests: 24,
        filter: {
          address: execAddr,
          topics: [[EXECUTED_TOPIC, TOPUP_TOPIC]],
        },
        fetchLogs: async (from, to, filter) => {
          const { result } = await rpcCallWithFallback<RawRpcLog[]>(logRpcs, 'eth_getLogs', [
            {
              fromBlock: `0x${from.toString(16)}`,
              toBlock: `0x${to.toString(16)}`,
              address: filter.address,
              topics: filter.topics,
            },
          ]);
          return result ?? [];
        },
      }).then((r) => r.logs).catch(() => [] as RawRpcLog[]),
    ),
  );
  const logs = perExecutorLogs.flat();

  const executedLogs: RawRpcLog[] = [];
  const topUpLogs: RawRpcLog[] = [];
  for (const log of logs) {
    const t0 = log.topics[0]?.toLowerCase();
    if (t0 === EXECUTED_TOPIC.toLowerCase()) executedLogs.push(log);
    else if (t0 === TOPUP_TOPIC.toLowerCase()) topUpLogs.push(log);
  }

  // Sort newest first
  executedLogs.sort((a, b) => Number(BigInt(b.blockNumber) - BigInt(a.blockNumber)));
  topUpLogs.sort((a, b) => Number(BigInt(b.blockNumber) - BigInt(a.blockNumber)));

  const topUps: MyTopUpEvent[] = [];
  let totalTopUpWei = 0n;
  for (const log of topUpLogs.slice(0, 20)) {
    try {
      const decoded = decodeEventLog({
        abi: UNIFIED_EXECUTOR_ABI,
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });
      if (decoded.eventName !== 'TopUp') continue;
      const args = decoded.args as { operator: Address; amount: bigint };
      totalTopUpWei += args.amount;
      const ethNum = Number(formatUnits(args.amount, 18));
      topUps.push({
        blockNumber: BigInt(log.blockNumber).toString(),
        txHash: log.transactionHash,
        executor: getAddress(log.address),
        operator: getAddress(args.operator),
        amountEth: ethNum.toFixed(6),
        amountUsd: ethNum * ethPriceUsd,
        explorerUrl: `${explorer}/tx/${log.transactionHash}`,
      });
    } catch {
      // skip malformed log
    }
  }

  // Enrich up to 40 most recent Executed events with receipt + calldata + block timestamp
  const recentExecLogs = executedLogs.slice(0, 40);
  const blockTsCache = new Map<string, string | null>();
  const getBlockTs = async (blockHex: Hex): Promise<string | null> => {
    if (blockTsCache.has(blockHex)) return blockTsCache.get(blockHex)!;
    try {
      const { result: blk } = await rpcCallWithFallback<RawBlock | null>(orderedRpcs, 'eth_getBlockByNumber', [blockHex, false], 6_000);
      const iso = blk ? new Date(Number(BigInt(blk.timestamp)) * 1_000).toISOString() : null;
      blockTsCache.set(blockHex, iso);
      return iso;
    } catch {
      blockTsCache.set(blockHex, null);
      return null;
    }
  };

  const sym = (a: Address) => tokenByAddr.get(a.toLowerCase())?.symbol ?? `${a.slice(0, 6)}…${a.slice(-4)}`;

  const enrichedTrades = await mapPool(recentExecLogs, 6, async (log): Promise<MyExecutedTrade | null> => {
    try {
      const decoded = decodeEventLog({
        abi: UNIFIED_EXECUTOR_ABI,
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });
      if (decoded.eventName !== 'Executed') return null;
      const args = decoded.args as { strategyId: number; flashSource: number; token: Address; profit: bigint };
      const profitTokenAddr = getAddress(args.token);
      const tokenMeta = tokenByAddr.get(profitTokenAddr.toLowerCase());
      const decimals = tokenMeta?.decimals ?? 18;
      const profitNum = Number(formatUnits(args.profit, decimals));
      const tokenPrice = prices.get(profitTokenAddr.toLowerCase()) ?? 0;
      const grossUsd = profitNum * tokenPrice;

      const [receiptRes, txRes, timestamp] = await Promise.all([
        rpcCallWithFallback<RawReceipt | null>(orderedRpcs, 'eth_getTransactionReceipt', [log.transactionHash], 6_000)
          .then((r) => r.result)
          .catch(() => null),
        rpcCallWithFallback<RawTx | null>(orderedRpcs, 'eth_getTransactionByHash', [log.transactionHash], 6_000)
          .then((r) => r.result)
          .catch(() => null),
        getBlockTs(log.blockNumber),
      ]);

      let gasUsed = 0n;
      let gasPrice = 0n;
      let l1Fee = 0n;
      if (receiptRes) {
        gasUsed = BigInt(receiptRes.gasUsed);
        gasPrice = BigInt(receiptRes.effectiveGasPrice);
        l1Fee = receiptRes.l1Fee ? BigInt(receiptRes.l1Fee) : 0n;
      }
      const costWei = gasUsed * gasPrice + l1Fee;
      const gasEthNum = Number(formatUnits(costWei, 18));
      const gasUsd = gasEthNum * ethPriceUsd;

      let route = `${tokenMeta?.symbol ?? sym(profitTokenAddr)} arb`;
      let hopsCount = 0;
      if (txRes?.input) {
        try {
          const { plan } = decodeExecute(txRes.input);
          hopsCount = plan.hops.length;
          if (plan.hops.length > 0) {
            const pathSyms = [sym(plan.hops[0]!.tokenIn), ...plan.hops.map((h) => sym(h.tokenOut))];
            const venues = [...new Set(plan.hops.map((h) => VENUE_LABEL[h.venue] ?? String(h.venue)))];
            route = `${pathSyms.join(' → ')} (${venues.join(' · ')})`;
          }
        } catch {
          // keep fallback label
        }
      }

      return {
        blockNumber: BigInt(log.blockNumber).toString(),
        timestamp,
        txHash: log.transactionHash,
        executor: getAddress(log.address),
        strategy: STRATEGY_LABEL[args.strategyId] ?? String(args.strategyId),
        flashSource: FLASH_LABEL[args.flashSource] ?? String(args.flashSource),
        profitTokenSymbol: tokenMeta?.symbol ?? sym(profitTokenAddr),
        profitTokenAddress: profitTokenAddr,
        profitAmount: profitNum.toLocaleString('en-US', { maximumFractionDigits: decimals <= 6 ? 4 : 6 }),
        grossUsd,
        gasEth: gasEthNum.toFixed(6),
        gasUsd,
        netUsd: grossUsd - gasUsd,
        gasUsed: gasUsed.toString(),
        gasGwei: Number(formatGwei(gasPrice)),
        route,
        hopsCount,
        explorerUrl: `${explorer}/tx/${log.transactionHash}`,
      };
    } catch {
      return null;
    }
  });

  const trades = enrichedTrades.filter((t): t is MyExecutedTrade => t !== null);
  const totalGrossUsd = trades.reduce((s, t) => s + t.grossUsd, 0);
  const totalGasUsd = trades.reduce((s, t) => s + t.gasUsd, 0);
  const totalNetUsd = trades.reduce((s, t) => s + t.netUsd, 0);

  const response: MyOnchainHistoryResponse = {
    chain,
    chainName: CHAINS[chain].name,
    fetchedAt: new Date().toISOString(),
    latestBlock: latestBlock.toString(),
    fromBlock: fromBlock.toString(),
    lookbackHours,
    avgBlockMs,
    ethPriceUsd,
    rpcUsed,
    addresses: {
      currentExecutor,
      scannedExecutors,
      executionWallet,
      ownerWallet,
    },
    executorStatus: {
      owner: execOwner,
      paused: execPaused,
      isOperator: execIsOp,
      ethBalance: execEthNum.toFixed(6),
      ethBalanceUsd: execEthNum * ethPriceUsd,
    },
    executionWallet: {
      address: executionWallet,
      ethBalance: walletEthNum.toFixed(6),
      ethBalanceUsd: walletEthNum * ethPriceUsd,
      txCount: Number(BigInt(txCountHex)),
      explorerUrl: `${explorer}/address/${executionWallet}`,
    },
    ownerWallet: {
      address: ownerWallet,
      ethBalance: ownerEthNum.toFixed(6),
      ethBalanceUsd: ownerEthNum * ethPriceUsd,
      tokensUsd,
      totalPortfolioUsd: ownerEthNum * ethPriceUsd + tokensUsd,
      tokenBalances,
      explorerUrl: `${explorer}/address/${ownerWallet}`,
    },
    summary: {
      executedCount: executedLogs.length,
      totalGrossUsd,
      totalGasUsd,
      totalNetUsd,
      topUpCount: topUpLogs.length,
      topUpEth: Number(formatUnits(totalTopUpWei, 18)).toFixed(6),
    },
    trades,
    topUps,
  };

  setCached(cacheKey, response);
  return response;
}

// ---------------------------------------------------------------------------
// 2. Live On-Chain Rival Discovery & Race Leaderboard
// ---------------------------------------------------------------------------

export interface CandidateArbTx {
  txHash: Hex;
  blockNumber: bigint;
  grossUsd: number;
  pools: string[];
  gainedTokens: string[];
}

/**
 * Pure helper (exported for unit tests): groups raw swap logs by transaction, filters to
 * multi-pool transactions, applies `RaceMeter`'s exact `netFlows` + `arbGross` check, and
 * returns confirmed atomic arbitrage candidates.
 */
export function detectAtomicArbsFromLogs(params: {
  logs: readonly RawRpcLog[];
  poolTokens: ReadonlyMap<string, [Address, Address] | null>;
  tokenDecimals: ReadonlyMap<string, number>;
  tokenSymbols: ReadonlyMap<string, string>;
  pricesUsd: ReadonlyMap<string, number>;
  dustUsd?: number;
}): { multiPoolTxs: number; arbs: CandidateArbTx[] } {
  const byTx = new Map<Hex, { blockNumber: bigint; deltas: PoolDelta[]; pools: Set<string> }>();
  for (const l of params.logs) {
    const d = decodeSwap({ address: l.address, topics: l.topics, data: l.data });
    if (!d) continue;
    let entry = byTx.get(l.transactionHash);
    if (!entry) {
      entry = { blockNumber: BigInt(l.blockNumber), deltas: [], pools: new Set() };
      byTx.set(l.transactionHash, entry);
    }
    entry.deltas.push(d);
    entry.pools.add(d.pool);
  }

  const pricer = (tokenAddrLower: string, raw: bigint): number | undefined => {
    const p = params.pricesUsd.get(tokenAddrLower);
    const dec = params.tokenDecimals.get(tokenAddrLower);
    if (p === undefined || dec === undefined) return undefined;
    return (Number(raw) / 10 ** dec) * p;
  };

  let multiPoolTxs = 0;
  const arbs: CandidateArbTx[] = [];

  for (const [txHash, entry] of byTx) {
    if (entry.pools.size < 2) continue;
    multiPoolTxs++;

    const enriched: PoolDelta[] = [];
    let missingTokens = false;
    for (const d of entry.deltas) {
      const pair = params.poolTokens.get(d.pool);
      if (!pair) {
        missingTokens = true;
        break;
      }
      enriched.push({ ...d, token0: pair[0], token1: pair[1] });
    }
    if (missingTokens) continue;

    const net = netFlows(enriched);
    if (!net) continue;
    const gross = arbGross(net, pricer, params.dustUsd ?? 0.01);
    if (gross === null || gross <= 0 || !Number.isFinite(gross)) continue;

    const gainedTokens: string[] = [];
    for (const [tAddr, amt] of net) {
      if (amt > 0n) {
        const usdVal = pricer(tAddr, amt);
        if (usdVal !== undefined && usdVal > (params.dustUsd ?? 0.01)) {
          gainedTokens.push(params.tokenSymbols.get(tAddr) ?? `${tAddr.slice(0, 6)}…${tAddr.slice(-4)}`);
        }
      }
    }

    arbs.push({
      txHash,
      blockNumber: entry.blockNumber,
      grossUsd: gross,
      pools: [...entry.pools],
      gainedTokens,
    });
  }

  arbs.sort((a, b) => Number(b.blockNumber - a.blockNumber) || b.grossUsd - a.grossUsd);
  return { multiPoolTxs, arbs };
}

/**
 * Pure helper (exported for unit tests): aggregates attributed on-chain arb fills into
 * a head-to-head summary and ranked operator leaderboard (Me vs Rivals).
 */
export function aggregateRivalLeaderboard(
  fills: readonly RivalArbFill[],
  explorerBaseUrl: string,
): { summary: RivalOnchainActivityResponse['summary']; leaderboard: RivalOperatorRow[] } {
  const byOp = new Map<
    string,
    {
      operator: Address;
      ours: boolean;
      contracts: Set<Address>;
      fills: number;
      grossUsd: number;
      gasUsd: number;
      gweis: number[];
      lastSeenBlock: bigint;
    }
  >();

  let ourFills = 0;
  let totalGrossUsd = 0;
  let totalGasUsd = 0;
  const allGweis: number[] = [];

  for (const f of fills) {
    totalGrossUsd += f.grossUsd;
    totalGasUsd += f.gasUsd;
    allGweis.push(f.gasGwei);
    if (f.ours) ourFills++;

    const key = f.operator.toLowerCase();
    let agg = byOp.get(key);
    if (!agg) {
      agg = {
        operator: f.operator,
        ours: f.ours,
        contracts: new Set(),
        fills: 0,
        grossUsd: 0,
        gasUsd: 0,
        gweis: [],
        lastSeenBlock: BigInt(f.blockNumber),
      };
      byOp.set(key, agg);
    }
    agg.fills++;
    agg.grossUsd += f.grossUsd;
    agg.gasUsd += f.gasUsd;
    agg.gweis.push(f.gasGwei);
    if (f.ours) agg.ours = true;
    if (f.contract) agg.contracts.add(f.contract);
    const blk = BigInt(f.blockNumber);
    if (blk > agg.lastSeenBlock) agg.lastSeenBlock = blk;
  }

  const totalArbFills = fills.length;
  const rows = [...byOp.values()]
    .sort((a, b) => b.fills - a.fills || b.grossUsd - a.grossUsd)
    .map((agg, idx): RivalOperatorRow => {
      const sharePct = totalArbFills > 0 ? (agg.fills / totalArbFills) * 100 : 0;
      const costPctOfGross = agg.grossUsd > 0 ? (agg.gasUsd / agg.grossUsd) * 100 : 0;
      return {
        rank: idx + 1,
        operator: agg.operator,
        ours: agg.ours,
        label: agg.ours ? 'You (Arbitron)' : `${agg.operator.slice(0, 6)}…${agg.operator.slice(-4)}`,
        contracts: [...agg.contracts],
        fills: agg.fills,
        sharePct,
        grossUsd: agg.grossUsd,
        gasUsd: agg.gasUsd,
        costPctOfGross,
        netUsd: agg.grossUsd - agg.gasUsd,
        medianGwei: medianNum(agg.gweis),
        lastSeenBlock: agg.lastSeenBlock.toString(),
        explorerUrl: `${explorerBaseUrl}/address/${agg.operator}`,
      };
    });

  const topRival = rows.find((r) => !r.ours);
  const rivalFills = totalArbFills - ourFills;

  return {
    summary: {
      totalArbFills,
      ourFills,
      rivalFills,
      ourSharePct: totalArbFills > 0 ? (ourFills / totalArbFills) * 100 : 0,
      topRivalSharePct: topRival ? topRival.sharePct : 0,
      uniqueOperators: rows.length,
      totalGrossUsd,
      totalGasUsd,
      totalNetUsd: totalGrossUsd - totalGasUsd,
      medianGasGwei: medianNum(allGweis),
    },
    leaderboard: rows,
  };
}

export interface FetchRivalsOptions {
  chain: SupportedOnchainChain;
  lookbackMinutes?: number;
  ourWallets?: readonly Address[];
  ourExecutors?: readonly Address[];
  maxReceipts?: number;
  rpcUrls?: readonly string[];
  forceRefresh?: boolean;
}

export async function fetchRivalOnchainActivity(opts: FetchRivalsOptions): Promise<RivalOnchainActivityResponse> {
  const chain = opts.chain;
  const defaults = resolveDeploymentDefaults(chain);
  const lookbackMinutes = Math.max(1, Math.min(30, Math.round(opts.lookbackMinutes ?? 5)));
  const maxReceipts = Math.max(10, Math.min(60, opts.maxReceipts ?? 40));

  const ourWalletList = opts.ourWallets && opts.ourWallets.length > 0 ? opts.ourWallets : [defaults.executionWallet];
  const ourExecutorList = opts.ourExecutors && opts.ourExecutors.length > 0
    ? opts.ourExecutors
    : [defaults.currentExecutor, ...defaults.previousExecutors];

  const ourWalletsSet = new Set(ourWalletList.map((a) => a.toLowerCase()));
  const ourExecutorsSet = new Set(ourExecutorList.map((a) => a.toLowerCase()));

  const cacheKey = `rivals:${chain}:${lookbackMinutes}:${[...ourWalletsSet].sort().join(',')}`;
  const cached = getCached<RivalOnchainActivityResponse>(cacheKey, opts.forceRefresh);
  if (cached) return cached;

  const stateRpcs = opts.rpcUrls && opts.rpcUrls.length > 0 ? [...opts.rpcUrls] : publicDashboardRpcUrls(chain, 'state');
  const swapLogRpcs = opts.rpcUrls && opts.rpcUrls.length > 0 ? [...opts.rpcUrls] : publicDashboardRpcUrls(chain, 'swap-logs');
  const client = makePublicClient(chain, stateRpcs, 10_000);
  const tokens: readonly TokenInfo[] = TOKENS[chain];
  const explorer = CHAINS[chain].explorer;

  // Read head block from swapLogRpcs so `toBlock` never exceeds the swap-log provider's head!
  const [{ latestBlock, avgBlockMs, rpcUsed }, { prices, ethPriceUsd }] = await Promise.all([
    estimateChainTiming(chain, swapLogRpcs),
    fetchLivePricesUsd(chain, client),
  ]);

  const orderedSwapRpcs = [rpcUsed, ...swapLogRpcs.filter((u) => u !== rpcUsed)];
  const orderedReceiptRpcs = [...new Set([...stateRpcs, ...orderedSwapRpcs])];

  // Cap block span so free public RPC scans finish quickly (~1-5 seconds)
  const rawBlocks = Math.round((lookbackMinutes * 60_000) / avgBlockMs);
  const maxBlocksForChain = chain === 'arbitrum' ? 4_000 : 1_000;
  const blocksToScan = BigInt(Math.max(40, Math.min(maxBlocksForChain, rawBlocks)));
  const fromBlock = latestBlock > blocksToScan ? latestBlock - blocksToScan : 0n;

  const swapTopics: Hex[] = [
    SWAP_TOPIC.V3 as Hex,
    SWAP_TOPIC.PCS as Hex,
    SWAP_TOPIC.UNIV2 as Hex,
    SWAP_TOPIC.AERO as Hex,
  ];

  const { logs, truncated } = await getLogsChunked({
    fromBlock,
    toBlock: latestBlock,
    initialChunkSize: chain === 'arbitrum' ? 1_000n : 95n,
    minChunkSize: 20n,
    maxRequests: 16,
    filter: { topics: [swapTopics] },
    fetchLogs: async (from, to, filter) => {
      const { result } = await rpcCallWithFallback<RawRpcLog[]>(orderedSwapRpcs, 'eth_getLogs', [
        {
          fromBlock: `0x${from.toString(16)}`,
          toBlock: `0x${to.toString(16)}`,
          topics: filter.topics,
        },
      ]);
      return result ?? [];
    },
  });

  // Pre-group swap logs to find multi-pool tx candidate pool addresses needing token0/token1 resolution
  const poolsByTx = new Map<Hex, Set<string>>();
  for (const l of logs) {
    let set = poolsByTx.get(l.transactionHash);
    if (!set) {
      set = new Set();
      poolsByTx.set(l.transactionHash, set);
    }
    set.add(l.address.toLowerCase());
  }

  const candidatePools = new Set<string>();
  for (const set of poolsByTx.values()) {
    if (set.size >= 2) {
      for (const p of set) {
        const key = `${chain}:${p}`;
        if (!poolTokenCache.has(key)) candidatePools.add(p);
      }
    }
  }

  // Batch-resolve unknown pool token0/token1 via Multicall3 (up to 250 pools per scan)
  const toResolve = [...candidatePools].slice(0, 250);
  if (toResolve.length > 0) {
    try {
      const contracts = toResolve.flatMap((poolAddr) => {
        const checksum = getAddress(poolAddr);
        return [
          { address: checksum, abi: POOL_TOKENS_ABI, functionName: 'token0' as const },
          { address: checksum, abi: POOL_TOKENS_ABI, functionName: 'token1' as const },
        ];
      });
      const mcRes = await client.multicall({ allowFailure: true, contracts });
      for (let i = 0; i < toResolve.length; i++) {
        const p = toResolve[i]!;
        const r0 = mcRes[i * 2];
        const r1 = mcRes[i * 2 + 1];
        if (
          r0?.status === 'success' &&
          r1?.status === 'success' &&
          typeof r0.result === 'string' &&
          typeof r1.result === 'string'
        ) {
          poolTokenCache.set(`${chain}:${p}`, [getAddress(r0.result), getAddress(r1.result)]);
        } else {
          poolTokenCache.set(`${chain}:${p}`, null);
        }
      }
    } catch {
      // Leave uncached pools out of this pass
    }
  }

  const chainPoolTokens = new Map<string, [Address, Address] | null>();
  for (const set of poolsByTx.values()) {
    if (set.size < 2) continue;
    for (const p of set) {
      const cachedPair = poolTokenCache.get(`${chain}:${p}`);
      if (cachedPair !== undefined) chainPoolTokens.set(p, cachedPair);
    }
  }

  const tokenDecimals = new Map(tokens.map((t) => [t.address.toLowerCase(), t.decimals]));
  const tokenSymbols = new Map(tokens.map((t) => [t.address.toLowerCase(), t.symbol]));

  const { multiPoolTxs, arbs } = detectAtomicArbsFromLogs({
    logs,
    poolTokens: chainPoolTokens,
    tokenDecimals,
    tokenSymbols,
    pricesUsd: prices,
    dustUsd: 0.01,
  });

  // Fetch receipts (and block timestamps) for the top/newest confirmed arbs
  const toFetch = arbs.slice(0, maxReceipts);
  const blockTsCache = new Map<string, string | null>();
  const getBlockTs = async (blk: bigint): Promise<string | null> => {
    const hex = `0x${blk.toString(16)}`;
    if (blockTsCache.has(hex)) return blockTsCache.get(hex)!;
    try {
      const { result: b } = await rpcCallWithFallback<RawBlock | null>(orderedReceiptRpcs, 'eth_getBlockByNumber', [hex, false], 6_000);
      const iso = b ? new Date(Number(BigInt(b.timestamp)) * 1_000).toISOString() : null;
      blockTsCache.set(hex, iso);
      return iso;
    } catch {
      blockTsCache.set(hex, null);
      return null;
    }
  };

  const fillsRaw = await mapPool(toFetch, 8, async (arb): Promise<RivalArbFill | null> => {
    try {
      const [receiptRes, timestamp] = await Promise.all([
        rpcCallWithFallback<RawReceipt | null>(orderedReceiptRpcs, 'eth_getTransactionReceipt', [arb.txHash], 6_000)
          .then((r) => r.result)
          .catch(() => null),
        getBlockTs(arb.blockNumber),
      ]);
      if (!receiptRes || receiptRes.status !== '0x1') return null;
      const operator = getAddress(receiptRes.from);
      const contract = receiptRes.to ? getAddress(receiptRes.to) : null;
      const ours =
        ourWalletsSet.has(operator.toLowerCase()) ||
        (contract !== null && ourExecutorsSet.has(contract.toLowerCase()));

      const gasUsed = BigInt(receiptRes.gasUsed);
      const gasPrice = BigInt(receiptRes.effectiveGasPrice);
      const l1Fee = receiptRes.l1Fee ? BigInt(receiptRes.l1Fee) : 0n;
      const costWei = gasUsed * gasPrice + l1Fee;
      const gasUsd = Number(formatUnits(costWei, 18)) * ethPriceUsd;

      return {
        blockNumber: arb.blockNumber.toString(),
        timestamp,
        txHash: arb.txHash,
        operator,
        contract,
        ours,
        actorLabel: ours ? 'You (Arbitron)' : `${operator.slice(0, 6)}…${operator.slice(-4)}`,
        grossUsd: arb.grossUsd,
        gasUsd,
        netUsd: arb.grossUsd - gasUsd,
        gasGwei: Number(formatGwei(gasPrice)),
        gasUsed: gasUsed.toString(),
        poolsCount: arb.pools.length,
        gainedTokens: arb.gainedTokens,
        explorerUrl: `${explorer}/tx/${arb.txHash}`,
      };
    } catch {
      return null;
    }
  });

  const fills = fillsRaw.filter((f): f is RivalArbFill => f !== null);
  const { summary, leaderboard } = aggregateRivalLeaderboard(fills, explorer);

  const response: RivalOnchainActivityResponse = {
    chain,
    chainName: CHAINS[chain].name,
    fetchedAt: new Date().toISOString(),
    latestBlock: latestBlock.toString(),
    fromBlock: fromBlock.toString(),
    blocksScanned: Number(latestBlock - fromBlock + 1n),
    lookbackMinutes,
    avgBlockMs,
    ethPriceUsd,
    rpcUsed,
    scanStats: {
      swapLogsScanned: logs.length,
      multiPoolTxs,
      confirmedArbs: arbs.length,
      receiptsFetched: fills.length,
      truncated,
    },
    summary,
    leaderboard,
    fills,
  };

  setCached(cacheKey, response);
  return response;
}
