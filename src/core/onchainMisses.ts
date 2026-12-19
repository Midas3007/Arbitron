/**
 * On-chain miss & revert discovery + "Who took it & how" attribution for the Trade Ledger
 * and Tx Inspector.
 *
 * Works purely from free public RPC endpoints (zero paid Alchemy CUs, zero explorer API keys):
 *  1. Uses batched k-ary binary search on `eth_getTransactionCount(wallet, block)` against
 *     free archive RPCs (`arb-pokt.nodies.app` on Arbitrum; `base-rpc.publicnode.com` /
 *     `base.drpc.org` / `mainnet.base.org` on Base) to pinpoint the exact block of every
 *     recent wallet transaction — wins, misses, AND reverts — in ~6-8 round trips (~1.5s).
 *  2. Fetches each block + receipt from fast public RPCs, decodes `UnifiedExecutor.execute()`
 *     calldata to get the exact route pools (including Uniswap V4 pool IDs), and replays
 *     reverted calls at the landing block to classify exact revert causes (`GapGone`,
 *     `InsufficientProfit`, `RepaymentShortfall`, `Expired`, vs contract faults).
 *  3. For every missed/reverted tx, scans swap logs on the exact pools in our route across
 *     the preceding few blocks + earlier tx indices in the same block, ranks the prior tx
 *     that took the gap (multi-pool atomic arb matching our pools > general arb > organic
 *     swap that moved price), and reports WHO took it (operator EOA + bot/router contract)
 *     and HOW (timing delta in blocks/txs/ms, gas bid vs ours, flash-loan/execution method).
 */
import {
  decodeErrorResult,
  formatGwei,
  formatUnits,
  getAddress,
  keccak256,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { CHAINS } from '../config/chains.js';
import { TOKENS } from '../config/registry/tokens.js';
import { getProtocols } from '../config/registry/venues.js';
import type { TokenInfo } from '../config/types.js';
import { UNIFIED_EXECUTOR_ABI } from './executorAbi.js';
import {
  publicDashboardRpcUrls,
  resolveDeploymentDefaults,
  type RawRpcLog,
  type SupportedOnchainChain,
} from './onchainHistory.js';
import { decodeExecute, decodeV4HopData, FLASH_SOURCE, STRATEGY, VENUE, type Plan } from './planCodec.js';
import { classifyRevertData, RACE_ERRORS } from './revertCause.js';
import { SWAP_TOPIC } from '../monitoring/raceMeter.js';
import { v4PoolId } from '../watcher/stateReader.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface GapTakerInfo {
  operator: Address;
  contract: Address | null;
  contractLabel: string;
  txHash: Hex;
  blockNumber: string;
  txIndex: number;
  isOurs: boolean;
  kind: 'rival-arb' | 'self-arb' | 'order-flow';
  mechanism: string;
  flashMechanism: string;
  timingDelta: string;
  blocksEarlier: number;
  txIndexDelta: number;
  gasComparison: string;
  howSummary: string;
  takerGasGwei: number;
  takerGasUsd: number;
  matchedPools: number;
  totalTakerPools: number;
  explorerTxUrl: string;
  explorerOperatorUrl: string;
}

export interface OnchainAttemptRecord {
  chain: SupportedOnchainChain;
  blockNumber: string;
  txIndex: number;
  timestamp: string | null;
  txHash: Hex;
  nonce: number;
  status: 'won' | 'missed' | 'reverted';
  revertReason: string;
  revertDetail: string;
  strategy: string;
  flashSource: string;
  route: string;
  hopsCount: number;
  gasUsed: string;
  gasGwei: number;
  gasUsd: number;
  grossUsd: number;
  netUsd: number;
  profitTokenSymbol: string;
  profitAmount: string;
  explorerUrl: string;
  takenBy: GapTakerInfo | null;
}

export interface NonceBlockHit {
  blockNumber: bigint;
  fromNonce: number; // inclusive
  toNonce: number; // inclusive
}

interface RawBlockFull {
  number: Hex;
  timestamp: Hex;
  transactions: {
    hash: Hex;
    from: Address;
    to: Address | null;
    input: Hex;
    nonce: Hex;
    transactionIndex?: Hex;
    gasPrice?: Hex;
    maxFeePerGas?: Hex;
    maxPriorityFeePerGas?: Hex;
  }[];
}

export interface RawReceiptWithLogs {
  transactionHash: Hex;
  blockNumber: Hex;
  transactionIndex: Hex;
  status: Hex;
  from: Address;
  to: Address | null;
  gasUsed: Hex;
  effectiveGasPrice: Hex;
  l1Fee?: Hex;
  gasUsedForL1?: Hex;
  logs: {
    address: Address;
    topics: Hex[];
    data: Hex;
    blockNumber?: Hex;
    transactionHash?: Hex;
    transactionIndex?: Hex;
    logIndex?: Hex;
  }[];
}

interface RawLogWithIndex extends RawRpcLog {
  transactionIndex?: Hex;
}

// ---------------------------------------------------------------------------
// Constants & Known Contracts
// ---------------------------------------------------------------------------

const STRATEGY_LABEL: Record<number, string> = Object.fromEntries(
  Object.entries(STRATEGY).map(([k, v]) => [v, k]),
);
const FLASH_LABEL: Record<number, string> = Object.fromEntries(
  Object.entries(FLASH_SOURCE).map(([k, v]) => [v, k]),
);
const VENUE_LABEL: Record<number, string> = Object.fromEntries(
  Object.entries(VENUE).map(([k, v]) => [v, k]),
);

const BALANCER_V2_VAULT = '0xba12222222228d8ba445958a75a0704d566bf2c8';
const BALANCER_V2_FLASH_TOPIC = keccak256(toHex('FlashLoan(address,address,uint256,uint256)')).toLowerCase();
const AAVE_V3_FLASH_TOPIC = keccak256(toHex('FlashLoan(address,address,address,uint256,uint8,uint256,uint16)')).toLowerCase();
const MORPHO_FLASH_TOPIC = keccak256(toHex('FlashLoan(address,address,uint256)')).toLowerCase();
const V3_FLASH_TOPIC = keccak256(toHex('Flash(address,address,uint256,uint256,uint256,uint256)')).toLowerCase();

const KNOWN_CONTRACTS: Record<string, string> = {
  // Uniswap Universal Routers (Arb + Base)
  '0xa51afafe0263b40edaef0df8781ea9aa03e381a3': 'Uniswap Universal Router v2',
  '0x5e325eda8064b456f4781070c0738d849c824258': 'Uniswap Universal Router v1.2',
  '0xec8b0f7ffe3ae75d7ffab09429e3675bb63503e4': 'Uniswap Universal Router v1',
  '0x6ff5693b99212da76ad316178a184ab56d299b43': 'Uniswap Universal Router v2',
  '0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad': 'Uniswap Universal Router v1.2',
  '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45': 'Uniswap SwapRouter02',
  '0xe592427a0aece92de3edee1f18e0157c05861564': 'Uniswap SwapRouter v1',
  '0x2626664c2603336e57b271c5c0b26f421741e481': 'Uniswap SwapRouter02',
  // Camelot / Aerodrome / Pancake
  '0x1f721e2e82f6676fce4ea07a59a7cf0987a89f5b': 'Camelot V3 Router',
  '0xc873fecbd354f5a56e00e710b90ef4201db2448d': 'Camelot V2 Router',
  '0xbe6d8f0d05cc4be24d5167a3ef062215be6d18a5': 'Aerodrome Slipstream Router',
  '0xcf77a3ba9a5ca399b7c97c74d54e5b1beb874e43': 'Aerodrome V2 Router',
  '0x1b81d678ffb9c0263b24a97847620c99d213eb14': 'PancakeSwap V3 Router',
  // Major aggregators (helps separate organic order-flow swaps from MEV bots)
  '0x111111125421ca6dc452d289314280a0f8842a65': '1inch Aggregation Router v6',
  '0x1111111254eeb25477b68fb85ed929f73a960582': '1inch Aggregation Router v5',
  '0xa669e7a0d4b3e4fa48af2de86bd4cd7126be4e13': 'Odos Router v2',
  '0x19ceead7105607cd444f5ad10dd51356436095a1': 'Odos Router v2',
  '0x6131b5fae19ea4f9d964eac0408e4408b66337b5': 'KyberSwap MetaRouter',
  '0xdef171fe48cf0115b1d80b88dc8eab59176fee57': 'ParaSwap Augustus v5',
  '0x6a000f20005980200259b80c5102003040001068': 'ParaSwap Augustus v6',
  '0x0000000000001ff3684f28c67538d4d072c22734': '0x AllowanceHolder',
  '0xdef1c0ded9bec7f1a1670819833240f027b25eff': '0x Exchange Proxy',
  '0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae': 'LI.FI Diamond',
};

const ALL_SWAP_TOPICS: readonly Hex[] = [
  SWAP_TOPIC.V3 as Hex,
  SWAP_TOPIC.PCS as Hex,
  SWAP_TOPIC.UNIV2 as Hex,
  SWAP_TOPIC.AERO as Hex,
  SWAP_TOPIC.V4 as Hex,
];
const SWAP_TOPIC_SET = new Set<string>(ALL_SWAP_TOPICS.map((t) => t.toLowerCase()));

/** Free archive-capable RPC URLs used ONLY for historical `eth_getTransactionCount` binary search & revert replays. */
export function archiveRpcUrls(chain: SupportedOnchainChain): string[] {
  if (chain === 'arbitrum') {
    return ['https://arb-pokt.nodies.app'];
  }
  return [
    'https://base-rpc.publicnode.com',
    'https://base.drpc.org',
    'https://mainnet.base.org',
  ];
}

// ---------------------------------------------------------------------------
// Pure Helpers (exported for unit tests)
// ---------------------------------------------------------------------------

/**
 * Batched k-ary interval binary search over monotonically non-decreasing wallet nonces.
 * Pinpoints the exact block number(s) of up to the `maxTxs` newest transactions in `[fromBlock, toBlock]`.
 */
export async function findNonceBlocks(opts: {
  fromBlock: bigint;
  toBlock: bigint;
  maxTxs: number;
  batchGetNonces: (blocks: readonly bigint[]) => Promise<readonly number[]>;
  maxBatchSize?: number;
  maxRounds?: number;
}): Promise<{ hits: NonceBlockHit[]; totalInWindow: number; latestNonce: number }> {
  const maxBatch = Math.max(4, opts.maxBatchSize ?? 42);
  const maxRounds = Math.max(8, opts.maxRounds ?? 24);
  if (opts.toBlock <= opts.fromBlock || opts.maxTxs <= 0) {
    return { hits: [], totalInWindow: 0, latestNonce: 0 };
  }

  const [nFrom, nTo] = await opts.batchGetNonces([opts.fromBlock, opts.toBlock]);
  const startNonce = nFrom ?? 0;
  const endNonce = nTo ?? 0;
  const totalInWindow = Math.max(0, endNonce - startNonce);
  if (totalInWindow === 0) {
    return { hits: [], totalInWindow: 0, latestNonce: endNonce };
  }

  // Only hunt the newest `maxTxs` nonces: [minTargetNonce .. endNonce] (1-indexed tx count)
  const minTargetNonce = Math.max(startNonce + 1, endNonce - opts.maxTxs + 1);

  interface Interval {
    lo: bigint;
    hi: bigint;
    nLo: number;
    nHi: number;
  }

  let active: Interval[] = [{ lo: opts.fromBlock, hi: opts.toBlock, nLo: startNonce, nHi: endNonce }];
  const hits: NonceBlockHit[] = [];

  for (let round = 0; round < maxRounds && active.length > 0; round++) {
    // Keep only intervals that contain at least one target nonce >= minTargetNonce
    active = active.filter((iv) => iv.nHi > iv.nLo && iv.nHi >= minTargetNonce);
    if (active.length === 0) break;

    // Resolve any unit intervals immediately
    const toSplit: Interval[] = [];
    for (const iv of active) {
      if (iv.hi - iv.lo <= 1n) {
        hits.push({
          blockNumber: iv.hi,
          fromNonce: Math.max(iv.nLo + 1, minTargetNonce),
          toNonce: iv.nHi,
        });
      } else {
        toSplit.push(iv);
      }
    }
    if (toSplit.length === 0) break;

    // Split each active interval into k sub-intervals, dynamically sizing k to fit maxBatch
    const probesPerIv = Math.max(1, Math.min(7, Math.floor(maxBatch / toSplit.length)));
    const probeBlocks: bigint[] = [];
    const probeMap: { ivIdx: number; blocks: bigint[] }[] = [];

    for (let i = 0; i < toSplit.length; i++) {
      const iv = toSplit[i]!;
      const span = iv.hi - iv.lo;
      const count = Math.min(probesPerIv, Number(span - 1n));
      const blocks: bigint[] = [];
      if (count > 0) {
        const step = span / BigInt(count + 1);
        let prev = iv.lo;
        for (let k = 1; k <= count; k++) {
          let b = iv.lo + (step > 0n ? step * BigInt(k) : BigInt(k));
          if (b <= prev) b = prev + 1n;
          if (b >= iv.hi) break;
          blocks.push(b);
          probeBlocks.push(b);
          prev = b;
        }
      }
      probeMap.push({ ivIdx: i, blocks });
    }

    if (probeBlocks.length === 0) break;
    const probeNonces = await opts.batchGetNonces(probeBlocks);

    const nextActive: Interval[] = [];
    let offset = 0;
    for (const { ivIdx, blocks } of probeMap) {
      const iv = toSplit[ivIdx]!;
      const pts: { blk: bigint; n: number }[] = [{ blk: iv.lo, n: iv.nLo }];
      for (const b of blocks) {
        pts.push({ blk: b, n: probeNonces[offset++] ?? iv.nLo });
      }
      pts.push({ blk: iv.hi, n: iv.nHi });

      for (let j = 0; j + 1 < pts.length; j++) {
        const a = pts[j]!;
        const b = pts[j + 1]!;
        if (b.n > a.n && b.n >= minTargetNonce) {
          nextActive.push({ lo: a.blk, hi: b.blk, nLo: a.n, nHi: b.n });
        }
      }
    }
    active = nextActive;
  }

  // Sort newest block first
  hits.sort((a, b) => Number(b.blockNumber - a.blockNumber));
  return { hits, totalInWindow, latestNonce: endNonce };
}

/** Extracts tracked pool addresses and Uniswap V4 pool IDs from a decoded `Plan`. */
export function extractRouteTargets(plan: Plan): {
  pools: Address[];
  v4PoolIds: Hex[];
} {
  const poolSet = new Set<string>();
  const v4Set = new Set<string>();
  for (const h of plan.hops) {
    if (h.venue === VENUE.UNIV4) {
      try {
        const { key } = decodeV4HopData(h.data);
        v4Set.add(v4PoolId(key).toLowerCase());
      } catch {
        // ignore unparseable v4 hopData
      }
    } else if (h.pool && h.pool !== '0x0000000000000000000000000000000000000000') {
      poolSet.add(h.pool.toLowerCase());
    }
  }
  for (const c of plan.checks) {
    if (c.pool && c.pool !== '0x0000000000000000000000000000000000000000') {
      poolSet.add(c.pool.toLowerCase());
    }
  }
  return {
    pools: [...poolSet].map((a) => getAddress(a)),
    v4PoolIds: [...v4Set] as Hex[],
  };
}

/** Labels known router/aggregator contracts vs custom MEV bot contracts. */
export function labelKnownContract(
  contract: Address | null,
  isOurs: boolean,
  isAtomicArb: boolean,
): string {
  if (isOurs) return 'Arbitron Executor';
  if (!contract) return 'Direct EOA';
  const known = KNOWN_CONTRACTS[contract.toLowerCase()];
  if (known) return known;
  return isAtomicArb ? 'Custom MEV Bot' : `Contract ${contract.slice(0, 6)}…${contract.slice(-4)}`;
}

/** Infers flash-loan / capital mechanism from a taker transaction's receipt logs. */
export function detectFlashMechanism(
  logs: readonly { address: Address; topics: readonly Hex[] }[],
  v4PoolManager?: Address,
): string {
  const pmLc = v4PoolManager?.toLowerCase();
  let sawV4 = false;
  let sawBalancer = false;
  let sawAave = false;
  let sawMorpho = false;
  let sawV3Flash = false;
  let swapCount = 0;

  for (const l of logs) {
    const t0 = l.topics[0]?.toLowerCase() ?? '';
    const addr = l.address.toLowerCase();
    if (SWAP_TOPIC_SET.has(t0)) swapCount++;
    if (t0 === SWAP_TOPIC.V4 && (!pmLc || addr === pmLc)) sawV4 = true;
    if (addr === BALANCER_V2_VAULT && t0 === BALANCER_V2_FLASH_TOPIC) sawBalancer = true;
    if (t0 === AAVE_V3_FLASH_TOPIC) sawAave = true;
    if (t0 === MORPHO_FLASH_TOPIC) sawMorpho = true;
    if (t0 === V3_FLASH_TOPIC) sawV3Flash = true;
  }

  if (sawBalancer) return 'Balancer V2 flash';
  if (sawAave) return 'Aave V3 flash';
  if (sawMorpho) return 'Morpho flash';
  if (sawV3Flash) return 'V3 flash loan';
  if (sawV4) return 'Uniswap V4';
  if (swapCount >= 2) return 'Flash-swap / inventory';
  return 'Direct swap';
}

export interface IdentifyTakerInput {
  chain: SupportedOnchainChain;
  ourTxHash: Hex;
  ourBlock: bigint;
  ourTxIndex: number;
  ourGasGwei: number;
  ourRoutePools: readonly string[]; // lowercase pool addresses or V4 pool IDs
  avgBlockMs: number;
  ethPriceUsd: number;
  ourWallets: ReadonlySet<string>;
  ourExecutors: ReadonlySet<string>;
  v4PoolManager?: Address;
  /** Swap logs on our route pools across `[ourBlock - lookback, ourBlock]`. */
  poolLogs: readonly {
    address: Address;
    topics: readonly Hex[];
    blockNumber: bigint;
    transactionHash: Hex;
    transactionIndex: number;
  }[];
  /** Full receipt of candidate prior transactions keyed by lowercase txHash. */
  receipts: ReadonlyMap<string, RawReceiptWithLogs>;
}

/**
 * Pure rival-attribution engine (exported for unit tests):
 * Ranks prior transactions that touched our route's pools right before our tx reverted,
 * determines WHO took the gap (EOA + contract) and HOW (mechanism, timing delta, gas bid).
 */
export function identifyGapTaker(input: IdentifyTakerInput): GapTakerInfo | null {
  const ourHashLc = input.ourTxHash.toLowerCase();
  const routeSet = new Set(input.ourRoutePools.map((p) => p.toLowerCase()));
  const pmLc = input.v4PoolManager?.toLowerCase();

  // Group strictly-prior swap logs by transaction hash
  interface Candidate {
    txHash: Hex;
    blockNumber: bigint;
    txIndex: number;
    matchedPools: Set<string>;
  }
  const byTx = new Map<string, Candidate>();
  for (const log of input.poolLogs) {
    const hashLc = log.transactionHash.toLowerCase();
    if (hashLc === ourHashLc) continue;
    // Must land strictly BEFORE our tx
    if (log.blockNumber > input.ourBlock) continue;
    if (log.blockNumber === input.ourBlock && log.transactionIndex >= input.ourTxIndex) continue;

    const t0 = log.topics[0]?.toLowerCase() ?? '';
    if (!SWAP_TOPIC_SET.has(t0)) continue;
    const poolKey =
      t0 === SWAP_TOPIC.V4 && (!pmLc || log.address.toLowerCase() === pmLc) && log.topics[1]
        ? log.topics[1].toLowerCase()
        : log.address.toLowerCase();
    if (routeSet.size > 0 && !routeSet.has(poolKey)) continue;

    let cand = byTx.get(hashLc);
    if (!cand) {
      cand = {
        txHash: log.transactionHash,
        blockNumber: log.blockNumber,
        txIndex: log.transactionIndex,
        matchedPools: new Set(),
      };
      byTx.set(hashLc, cand);
    }
    cand.matchedPools.add(poolKey);
  }

  if (byTx.size === 0) return null;

  // Enrich each candidate with receipt swap-pool count & rank:
  // Priority: (1) matched >= 2 of our pools (exact corridor arb), (2) multi-pool atomic arb
  // touching >= 1 of our pools, (3) closest organic swap in time on our pool.
  interface Scored {
    cand: Candidate;
    rec: RawReceiptWithLogs;
    totalSwapPools: number;
    isMultiPoolArb: boolean;
    score: number;
  }

  const scored: Scored[] = [];
  for (const [hashLc, cand] of byTx) {
    const rec = input.receipts.get(hashLc);
    if (!rec || rec.status !== '0x1') continue;

    const takerPools = new Set<string>();
    for (const l of rec.logs) {
      const t0 = l.topics[0]?.toLowerCase() ?? '';
      if (!SWAP_TOPIC_SET.has(t0)) continue;
      const k = t0 === SWAP_TOPIC.V4 && l.topics[1] ? l.topics[1].toLowerCase() : l.address.toLowerCase();
      takerPools.add(k);
    }
    const totalSwapPools = takerPools.size;
    const isMultiPoolArb = totalSwapPools >= 2;
    const blocksEarlier = Number(input.ourBlock - cand.blockNumber);
    const sameBlockBonus = blocksEarlier === 0 ? 30 : Math.max(0, 20 - blocksEarlier * 2);
    // Exact corridor match (>=2 matched pools) strongly dominates; then any multi-pool arb; then closest swap
    const score =
      (cand.matchedPools.size >= 2 ? 1000 : 0) +
      cand.matchedPools.size * 120 +
      (isMultiPoolArb ? 200 : 0) +
      sameBlockBonus;

    scored.push({ cand, rec, totalSwapPools, isMultiPoolArb, score });
  }

  if (scored.length === 0) return null;
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.cand.blockNumber - a.cand.blockNumber) ||
      b.cand.txIndex - a.cand.txIndex,
  );

  const winner = scored[0]!;
  const rec = winner.rec;
  const operator = getAddress(rec.from);
  const contract = rec.to ? getAddress(rec.to) : null;
  const isOurs =
    input.ourWallets.has(operator.toLowerCase()) ||
    (contract !== null && input.ourExecutors.has(contract.toLowerCase()));

  const gasUsed = BigInt(rec.gasUsed);
  const gasPrice = BigInt(rec.effectiveGasPrice);
  const l1Fee = rec.l1Fee ? BigInt(rec.l1Fee) : 0n;
  const takerGasGwei = Number(formatGwei(gasPrice));
  const takerGasUsd = Number(formatUnits(gasUsed * gasPrice + l1Fee, 18)) * input.ethPriceUsd;

  const blocksEarlier = Number(input.ourBlock - winner.cand.blockNumber);
  const txIndexDelta = blocksEarlier === 0 ? Math.max(1, input.ourTxIndex - winner.cand.txIndex) : 0;
  const approxMs = blocksEarlier * input.avgBlockMs;

  const timingDelta =
    blocksEarlier === 0
      ? `Same block, ${txIndexDelta} tx${txIndexDelta === 1 ? '' : 's'} earlier (#${winner.cand.txIndex} vs #${input.ourTxIndex})`
      : `${blocksEarlier} block${blocksEarlier === 1 ? '' : 's'} earlier (~${approxMs >= 1000 ? `${(approxMs / 1000).toFixed(1)}s` : `${approxMs}ms`})`;

  const flashMechanism = detectFlashMechanism(rec.logs, input.v4PoolManager);
  const contractLabel = labelKnownContract(contract, isOurs, winner.isMultiPoolArb);
  const isKnownAggregator =
    contract !== null &&
    KNOWN_CONTRACTS[contract.toLowerCase()] !== undefined &&
    !winner.isMultiPoolArb;

  const kind: GapTakerInfo['kind'] = isOurs
    ? 'self-arb'
    : winner.isMultiPoolArb && !isKnownAggregator
      ? 'rival-arb'
      : 'order-flow';

  const matched = winner.cand.matchedPools.size;
  const routeTotal = Math.max(matched, routeSet.size);
  const mechanism =
    kind === 'order-flow'
      ? `Order flow (${contractLabel} moved pool)`
      : `Atomic arb (${matched}/${routeTotal} pools · ${flashMechanism})`;

  const ordering = CHAINS[input.chain].ordering;
  let gasComparison: string;
  if (ordering === 'priority-fee' || takerGasGwei > input.ourGasGwei * 1.25) {
    const ratio = input.ourGasGwei > 0 ? takerGasGwei / input.ourGasGwei : 0;
    if (ratio >= 1.25) {
      gasComparison = `Outbid gas ${takerGasGwei.toFixed(3)} vs ${input.ourGasGwei.toFixed(3)} gwei (${ratio.toFixed(1)}×)`;
    } else if (ordering === 'priority-fee' && ratio > 0 && ratio < 0.85) {
      gasComparison = `Faster arrival (lower gas ${takerGasGwei.toFixed(3)} vs ${input.ourGasGwei.toFixed(3)} gwei)`;
    } else {
      gasComparison = `Similar gas (${takerGasGwei.toFixed(3)} vs ${input.ourGasGwei.toFixed(3)} gwei)`;
    }
  } else {
    gasComparison = `FCFS speed win (${takerGasGwei.toFixed(3)} vs ${input.ourGasGwei.toFixed(3)} gwei)`;
  }

  const howSummary = `${mechanism} · ${timingDelta} · ${gasComparison}`;
  const explorer = CHAINS[input.chain].explorer;

  return {
    operator,
    contract,
    contractLabel,
    txHash: winner.cand.txHash,
    blockNumber: winner.cand.blockNumber.toString(),
    txIndex: winner.cand.txIndex,
    isOurs,
    kind,
    mechanism,
    flashMechanism,
    timingDelta,
    blocksEarlier,
    txIndexDelta,
    gasComparison,
    howSummary,
    takerGasGwei,
    takerGasUsd,
    matchedPools: matched,
    totalTakerPools: winner.totalSwapPools,
    explorerTxUrl: `${explorer}/tx/${winner.cand.txHash}`,
    explorerOperatorUrl: `${explorer}/address/${operator}`,
  };
}

// ---------------------------------------------------------------------------
// JSON-RPC Batch & Fallback Helpers
// ---------------------------------------------------------------------------

async function rpcBatchSingleChunk(
  urls: readonly string[],
  calls: readonly [string, unknown[]][],
  timeoutMs = 8_000,
): Promise<unknown[]> {
  if (calls.length === 0) return [];
  let lastErr: Error | null = null;
  for (const url of urls) {
    try {
      const payload = calls.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params }));
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status} from ${url}`);
        continue;
      }
      const body = (await res.json()) as unknown;
      if (!Array.isArray(body)) {
        const errMsg = (body as { error?: { message?: string } })?.error?.message ?? 'non-array batch response';
        lastErr = new Error(errMsg);
        continue;
      }
      const byId = new Map<number, { result?: unknown; error?: { message?: string } }>();
      for (const item of body as { id: number; result?: unknown; error?: { message?: string } }[]) {
        byId.set(item.id, item);
      }
      const out: unknown[] = [];
      let batchError: string | null = null;
      for (let i = 0; i < calls.length; i++) {
        const entry = byId.get(i);
        if (!entry || entry.error) {
          batchError = entry?.error?.message ?? 'missing batch entry';
          break;
        }
        out.push(entry.result);
      }
      if (batchError) {
        lastErr = new Error(batchError);
        continue;
      }
      return out;
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
  }
  throw lastErr ?? new Error('All RPC endpoints failed for batch call');
}

async function rpcBatch(
  urls: readonly string[],
  calls: readonly [string, unknown[]][],
  timeoutMs = 8_000,
  chunkSize = 10,
): Promise<unknown[]> {
  if (calls.length <= chunkSize) return rpcBatchSingleChunk(urls, calls, timeoutMs);
  const chunks: [string, unknown[]][][] = [];
  for (let i = 0; i < calls.length; i += chunkSize) {
    chunks.push(calls.slice(i, i + chunkSize) as [string, unknown[]][]);
  }
  const results = await mapPool(chunks, 2, (chunk) => rpcBatchSingleChunk(urls, chunk, timeoutMs));
  return results.flat();
}

async function rpcSingle<T>(
  urls: readonly string[],
  method: string,
  params: unknown[],
  timeoutMs = 7_000,
): Promise<T> {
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
      const body = (await res.json()) as { result?: T; error?: { message?: string; data?: Hex } };
      if (body.error) {
        const err = new Error(body.error.message ?? 'RPC error') as Error & { data?: Hex };
        err.data = body.error.data;
        throw err;
      }
      return body.result as T;
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
      // Propagate revert data immediately without retrying other RPCs
      if ((lastErr as Error & { data?: Hex }).data || /revert|execution reverted/i.test(lastErr.message)) {
        throw lastErr;
      }
    }
  }
  throw lastErr ?? new Error(`RPC failed for ${method}`);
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

/**
 * Replays a reverted call against archive state at `blockNumber` (or `blockNumber - 1`) to
 * extract the exact custom error name (`GapGone`, `InsufficientProfit`, `RepaymentShortfall`, etc.).
 */
export async function replayRevertReason(opts: {
  chain: SupportedOnchainChain;
  from: Address;
  to: Address;
  input: Hex;
  blockNumber: bigint;
  gasUsed: bigint;
  gasUsedForL1?: bigint;
  archiveUrls: readonly string[];
}): Promise<{ kind: 'missed' | 'reverted'; reason: string; detail: string }> {
  const execGas =
    opts.gasUsedForL1 !== undefined && opts.gasUsed > opts.gasUsedForL1
      ? opts.gasUsed - opts.gasUsedForL1
      : opts.gasUsed;

  const tryCall = async (blkHex: string): Promise<{ ok: true } | { ok: false; data?: Hex; message: string }> => {
    try {
      await rpcSingle(opts.archiveUrls, 'eth_call', [{ from: opts.from, to: opts.to, data: opts.input }, blkHex], 4_000);
      return { ok: true };
    } catch (e) {
      const err = e as Error & { data?: Hex };
      return { ok: false, data: err.data, message: err.message };
    }
  };

  const res = await tryCall(`0x${opts.blockNumber.toString(16)}`);
  if (res.ok) {
    return { kind: 'missed', reason: 'StateChanged', detail: 'State moved within the landing block (lost race)' };
  }

  const hexData = res.data && res.data.startsWith('0x') && res.data.length >= 10 ? res.data : undefined;
  if (hexData) {
    try {
      const decoded = decodeErrorResult({ abi: UNIFIED_EXECUTOR_ABI, data: hexData }) as { errorName: string };
      const isRace = RACE_ERRORS.has(decoded.errorName) || classifyRevertData(hexData, res.message) === 'lost-race';
      return {
        kind: isRace ? 'missed' : 'reverted',
        reason: decoded.errorName,
        detail: isRace
          ? `${decoded.errorName}: gap closed before tx executed`
          : `${decoded.errorName} (contract revert)`,
      };
    } catch {
      // not a UnifiedExecutor error
    }
  }

  if (res.data || /revert/i.test(res.message)) {
    const cls = classifyRevertData(hexData, res.message);
    const named = /\b(GapGone|InsufficientProfit|InsufficientOutput|PartialFill|Expired|RepaymentShortfall|HealthFactorNotBelowThreshold)\b/.exec(res.message)?.[1];
    return {
      kind: cls === 'lost-race' ? 'missed' : 'reverted',
      reason: named ?? (cls === 'lost-race' ? 'LostRace' : 'Reverted'),
      detail: res.message.split('\n')[0]!.slice(0, 120),
    };
  }

  if (execGas < 100_000n) {
    return {
      kind: 'missed',
      reason: 'GapGone (pre-check)',
      detail: `Reverted early (${execGas.toLocaleString('en-US')} L2 gas — price check failed before swap)`,
    };
  }
  return {
    kind: 'reverted',
    reason: 'Reverted',
    detail: `Reverted on-chain (${execGas.toLocaleString('en-US')} L2 gas)`,
  };
}

// ---------------------------------------------------------------------------
// Single-Tx Rival Attribution (shared by Trade Ledger & Tx Inspector)
// ---------------------------------------------------------------------------

export async function diagnoseRevertedTxTaker(opts: {
  chain: SupportedOnchainChain;
  txHash: Hex;
  blockNumber: bigint;
  txIndex: number;
  ourGasGwei: number;
  plan: Plan;
  avgBlockMs?: number;
  ethPriceUsd?: number;
  ourWallets?: readonly Address[];
  ourExecutors?: readonly Address[];
}): Promise<GapTakerInfo | null> {
  const { pools, v4PoolIds } = extractRouteTargets(opts.plan);
  if (pools.length === 0 && v4PoolIds.length === 0) return null;

  const logRpcs = publicDashboardRpcUrls(opts.chain, 'contract-logs');
  const stateRpcs = publicDashboardRpcUrls(opts.chain, 'state');
  const v4PoolManager = getProtocols(opts.chain).uniswapV4?.poolManager;
  const avgMs = opts.avgBlockMs ?? (opts.chain === 'arbitrum' ? 260 : 200);
  const lookback = BigInt(Math.max(4, Math.min(20, Math.round(3_000 / Math.max(100, avgMs)))));
  const fromBlock = opts.blockNumber > lookback ? opts.blockNumber - lookback : 0n;
  const fromHex = `0x${fromBlock.toString(16)}`;
  const toHexBlk = `0x${opts.blockNumber.toString(16)}`;

  const logFetches: Promise<RawLogWithIndex[]>[] = [];
  if (pools.length > 0) {
    logFetches.push(
      rpcSingle<RawLogWithIndex[]>(logRpcs, 'eth_getLogs', [
        {
          fromBlock: fromHex,
          toBlock: toHexBlk,
          address: pools.length === 1 ? pools[0] : pools,
          topics: [[SWAP_TOPIC.V3, SWAP_TOPIC.PCS, SWAP_TOPIC.UNIV2, SWAP_TOPIC.AERO]],
        },
      ]).catch(() => []),
    );
  }
  if (v4PoolIds.length > 0 && v4PoolManager) {
    logFetches.push(
      rpcSingle<RawLogWithIndex[]>(logRpcs, 'eth_getLogs', [
        {
          fromBlock: fromHex,
          toBlock: toHexBlk,
          address: v4PoolManager,
          topics: [SWAP_TOPIC.V4, v4PoolIds],
        },
      ]).catch(() => []),
    );
  }

  const rawLogs = (await Promise.all(logFetches)).flat();
  if (rawLogs.length === 0) return null;

  const parsedLogs = rawLogs
    .map((l) => ({
      address: l.address,
      topics: l.topics,
      blockNumber: BigInt(l.blockNumber),
      transactionHash: l.transactionHash,
      transactionIndex: l.transactionIndex ? Number(BigInt(l.transactionIndex)) : 0,
    }))
    .filter(
      (l) =>
        l.transactionHash.toLowerCase() !== opts.txHash.toLowerCase() &&
        (l.blockNumber < opts.blockNumber || (l.blockNumber === opts.blockNumber && l.transactionIndex < opts.txIndex)),
    );

  if (parsedLogs.length === 0) return null;

  // Deduplicate top candidate prior txs (prefer those touching multiple of our pools or closest to our block)
  const candCounts = new Map<string, { hash: Hex; matched: Set<string>; blk: bigint; idx: number }>();
  for (const l of parsedLogs) {
    const h = l.transactionHash.toLowerCase();
    const k = l.topics[0]?.toLowerCase() === SWAP_TOPIC.V4 && l.topics[1] ? l.topics[1].toLowerCase() : l.address.toLowerCase();
    let e = candCounts.get(h);
    if (!e) {
      e = { hash: l.transactionHash, matched: new Set(), blk: l.blockNumber, idx: l.transactionIndex };
      candCounts.set(h, e);
    }
    e.matched.add(k);
  }

  const topHashes = [...candCounts.values()]
    .sort((a, b) => b.matched.size - a.matched.size || Number(b.blk - a.blk) || b.idx - a.idx)
    .slice(0, 6)
    .map((c) => c.hash);

  const receipts = new Map<string, RawReceiptWithLogs>();
  try {
    const recArr = (await rpcBatch(
      stateRpcs,
      topHashes.map((h) => ['eth_getTransactionReceipt', [h]]),
      6_000,
    )) as (RawReceiptWithLogs | null)[];
    for (const r of recArr) {
      if (r?.transactionHash) receipts.set(r.transactionHash.toLowerCase(), r);
    }
  } catch {
    // Fallback to individual receipt reads
    const recs = await mapPool(topHashes, 4, (h) =>
      rpcSingle<RawReceiptWithLogs | null>(stateRpcs, 'eth_getTransactionReceipt', [h], 5_000).catch(() => null),
    );
    for (const r of recs) {
      if (r?.transactionHash) receipts.set(r.transactionHash.toLowerCase(), r);
    }
  }

  const defaults = resolveDeploymentDefaults(opts.chain);
  const ourWallets = new Set(
    (opts.ourWallets?.length ? opts.ourWallets : [defaults.executionWallet]).map((a) => a.toLowerCase()),
  );
  const ourExecutors = new Set(
    (opts.ourExecutors?.length ? opts.ourExecutors : [defaults.currentExecutor, ...defaults.previousExecutors]).map((a) =>
      a.toLowerCase(),
    ),
  );

  return identifyGapTaker({
    chain: opts.chain,
    ourTxHash: opts.txHash,
    ourBlock: opts.blockNumber,
    ourTxIndex: opts.txIndex,
    ourGasGwei: opts.ourGasGwei,
    ourRoutePools: [...pools.map((p) => p.toLowerCase()), ...v4PoolIds.map((id) => id.toLowerCase())],
    avgBlockMs: opts.avgBlockMs ?? CHAINS[opts.chain].blockTimeMs,
    ethPriceUsd: opts.ethPriceUsd ?? 3_000,
    ourWallets,
    ourExecutors,
    v4PoolManager,
    poolLogs: parsedLogs,
    receipts,
  });
}

// ---------------------------------------------------------------------------
// Full Wallet Attempt History (Wins + Misses + Reverts + Takers)
// ---------------------------------------------------------------------------

const attemptsCache = new Map<string, { at: number; data: OnchainAttemptRecord[] }>();
const ATTEMPTS_TTL_MS = 25_000;

export async function fetchWalletAttemptsAndTakers(opts: {
  chain: SupportedOnchainChain;
  executionWallet: Address;
  fromBlock: bigint;
  latestBlock: bigint;
  avgBlockMs: number;
  ethPriceUsd: number;
  maxTxs?: number;
  forceRefresh?: boolean;
}): Promise<OnchainAttemptRecord[]> {
  const maxTxs = Math.max(1, Math.min(30, opts.maxTxs ?? 20));
  const cacheKey = `attempts:${opts.chain}:${opts.executionWallet}:${opts.fromBlock}:${maxTxs}`;
  if (!opts.forceRefresh) {
    const hit = attemptsCache.get(cacheKey);
    if (hit && Date.now() - hit.at < ATTEMPTS_TTL_MS) return hit.data;
  }

  const archUrls = archiveRpcUrls(opts.chain);
  const blockUrls = publicDashboardRpcUrls(opts.chain, 'state');
  const tokens: readonly TokenInfo[] = TOKENS[opts.chain];
  const tokenByAddr = new Map(tokens.map((t) => [t.address.toLowerCase(), t]));
  const sym = (a: Address) => tokenByAddr.get(a.toLowerCase())?.symbol ?? `${a.slice(0, 6)}…${a.slice(-4)}`;
  const explorer = CHAINS[opts.chain].explorer;
  const walletLc = opts.executionWallet.toLowerCase();

  // 1. Pinpoint exact blocks of the newest `maxTxs` wallet nonces via batched k-ary binary search
  const { hits } = await findNonceBlocks({
    fromBlock: opts.fromBlock,
    toBlock: opts.latestBlock,
    maxTxs,
    maxBatchSize: opts.chain === 'arbitrum' ? 20 : 30,
    batchGetNonces: async (blocks) => {
      const res = (await rpcBatch(
        archUrls,
        blocks.map((b) => ['eth_getTransactionCount', [opts.executionWallet, `0x${b.toString(16)}`]]),
        8_000,
        10,
      )) as Hex[];
      return res.map((h) => Number(BigInt(h)));
    },
  });

  if (hits.length === 0) {
    attemptsCache.set(cacheKey, { at: Date.now(), data: [] });
    return [];
  }

  // 2. Fetch full blocks (from non-archive public RPCs that allow fullTransactions=true)
  const uniqueBlocks = [...new Set(hits.map((h) => h.blockNumber))];
  const blocks = await mapPool(uniqueBlocks, 6, (blk) =>
    rpcSingle<RawBlockFull | null>(blockUrls, 'eth_getBlockByNumber', [`0x${blk.toString(16)}`, true], 7_000).catch(
      () => null,
    ),
  );

  interface FoundTx {
    blockNumber: bigint;
    timestamp: string | null;
    tx: RawBlockFull['transactions'][number];
  }
  const myTxs: FoundTx[] = [];
  for (const blk of blocks) {
    if (!blk?.transactions) continue;
    const bn = BigInt(blk.number);
    const ts = blk.timestamp ? new Date(Number(BigInt(blk.timestamp)) * 1_000).toISOString() : null;
    for (const tx of blk.transactions) {
      if (tx.from.toLowerCase() === walletLc) {
        myTxs.push({ blockNumber: bn, timestamp: ts, tx });
      }
    }
  }
  myTxs.sort((a, b) => Number(b.blockNumber - a.blockNumber) || Number(BigInt(b.tx.nonce) - BigInt(a.tx.nonce)));
  const selected = myTxs.slice(0, maxTxs);
  if (selected.length === 0) {
    attemptsCache.set(cacheKey, { at: Date.now(), data: [] });
    return [];
  }

  // 3. Batch-fetch receipts for all selected wallet txs
  const receiptsMap = new Map<string, RawReceiptWithLogs>();
  try {
    const recs = (await rpcBatch(
      blockUrls,
      selected.map((s) => ['eth_getTransactionReceipt', [s.tx.hash]]),
      8_000,
    )) as (RawReceiptWithLogs | null)[];
    for (const r of recs) {
      if (r?.transactionHash) receiptsMap.set(r.transactionHash.toLowerCase(), r);
    }
  } catch {
    const recs = await mapPool(selected, 6, (s) =>
      rpcSingle<RawReceiptWithLogs | null>(blockUrls, 'eth_getTransactionReceipt', [s.tx.hash], 6_000).catch(() => null),
    );
    for (const r of recs) {
      if (r?.transactionHash) receiptsMap.set(r.transactionHash.toLowerCase(), r);
    }
  }

  // 4. Decode route, classify revert cause, and diagnose WHO took it & HOW for each attempt
  const records = await mapPool(selected, 4, async (item): Promise<OnchainAttemptRecord | null> => {
    const rec = receiptsMap.get(item.tx.hash.toLowerCase());
    if (!rec) return null;

    const txIndex = Number(BigInt(rec.transactionIndex));
    const gasUsed = BigInt(rec.gasUsed);
    const gasPrice = BigInt(rec.effectiveGasPrice);
    const l1Fee = rec.l1Fee ? BigInt(rec.l1Fee) : 0n;
    const gasUsedForL1 = rec.gasUsedForL1 ? BigInt(rec.gasUsedForL1) : undefined;
    const gasEth = Number(formatUnits(gasUsed * gasPrice + l1Fee, 18));
    const gasUsd = gasEth * opts.ethPriceUsd;
    const gasGwei = Number(formatGwei(gasPrice));

    let strategy = 'TX';
    let flashSource = 'NONE';
    let route = item.tx.to ? `Call ${item.tx.to.slice(0, 6)}…${item.tx.to.slice(-4)}` : 'Contract deploy';
    let hopsCount = 0;
    let decodedPlan: Plan | null = null;
    let profitTokenSymbol = '';

    if (item.tx.input && item.tx.input.length >= 10) {
      try {
        const { strategyId, plan } = decodeExecute(item.tx.input);
        decodedPlan = plan;
        strategy = STRATEGY_LABEL[strategyId] ?? String(strategyId);
        flashSource = FLASH_LABEL[plan.flashSource] ?? String(plan.flashSource);
        hopsCount = plan.hops.length;
        profitTokenSymbol = sym(plan.flashToken);
        if (plan.hops.length > 0) {
          const pathSyms = [sym(plan.hops[0]!.tokenIn), ...plan.hops.map((h) => sym(h.tokenOut))];
          const venues = [...new Set(plan.hops.map((h) => VENUE_LABEL[h.venue] ?? String(h.venue)))];
          route = `${pathSyms.join(' → ')} (${venues.join(' · ')})`;
        } else {
          route = `${strategy} (${profitTokenSymbol})`;
        }
      } catch {
        // Non-execute tx (e.g. gas top-up, approval, admin call) — skip if it's a pure non-arb admin/transfer tx
        return null;
      }
    } else {
      return null;
    }

    const ok = rec.status === '0x1';
    if (ok) {
      return {
        chain: opts.chain,
        blockNumber: item.blockNumber.toString(),
        txIndex,
        timestamp: item.timestamp,
        txHash: item.tx.hash,
        nonce: Number(BigInt(item.tx.nonce)),
        status: 'won',
        revertReason: '',
        revertDetail: '',
        strategy,
        flashSource,
        route,
        hopsCount,
        gasUsed: gasUsed.toString(),
        gasGwei,
        gasUsd,
        grossUsd: 0,
        netUsd: -gasUsd,
        profitTokenSymbol,
        profitAmount: '',
        explorerUrl: `${explorer}/tx/${item.tx.hash}`,
        takenBy: null,
      };
    }

    // Reverted / Missed: classify exact revert reason + find WHO took the gap & HOW in parallel
    const [revInfo, takenBy] = await Promise.all([
      item.tx.to
        ? replayRevertReason({
            chain: opts.chain,
            from: item.tx.from,
            to: item.tx.to,
            input: item.tx.input,
            blockNumber: item.blockNumber,
            gasUsed,
            gasUsedForL1,
            archiveUrls: archUrls,
          })
        : Promise.resolve({ kind: 'reverted' as const, reason: 'Reverted', detail: 'Execution reverted' }),
      decodedPlan
        ? diagnoseRevertedTxTaker({
            chain: opts.chain,
            txHash: item.tx.hash,
            blockNumber: item.blockNumber,
            txIndex,
            ourGasGwei: gasGwei,
            plan: decodedPlan,
            avgBlockMs: opts.avgBlockMs,
            ethPriceUsd: opts.ethPriceUsd,
            ourWallets: [opts.executionWallet],
          }).catch(() => null)
        : Promise.resolve(null),
    ]);

    // If a rival or order flow demonstrably took our pools right before us, it's a miss (lost race)
    const status: 'missed' | 'reverted' =
      revInfo.kind === 'missed' || takenBy !== null ? 'missed' : 'reverted';

    return {
      chain: opts.chain,
      blockNumber: item.blockNumber.toString(),
      txIndex,
      timestamp: item.timestamp,
      txHash: item.tx.hash,
      nonce: Number(BigInt(item.tx.nonce)),
      status,
      revertReason: revInfo.reason,
      revertDetail: revInfo.detail,
      strategy,
      flashSource,
      route,
      hopsCount,
      gasUsed: gasUsed.toString(),
      gasGwei,
      gasUsd,
      grossUsd: 0,
      netUsd: -gasUsd,
      profitTokenSymbol,
      profitAmount: '0',
      explorerUrl: `${explorer}/tx/${item.tx.hash}`,
      takenBy,
    };
  });

  const clean = records.filter((r): r is OnchainAttemptRecord => r !== null);
  attemptsCache.set(cacheKey, { at: Date.now(), data: clean });
  return clean;
}
