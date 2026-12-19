/**
 * Typed environment loading.
 *
 * There are TWO env files and TWO schemas, one per process trust domain:
 *
 *   .env         -> engine processes (watcher / engine / workers / broadcaster / monitoring)
 *   .env.signer  -> signer daemon only (private key or KMS credentials)
 *
 * The engine refuses to boot if any signer secret is visible in its environment
 * (defence in depth against a mis-deployed .env that contains a key).
 */
import { z } from 'zod';
import { CHAINS } from './chains.js';
import { isRetiredExecutor } from './registry/retired.js';
import type { ChainKey } from './types.js';

/** Variables that must only ever exist in the signer daemon's environment. */
export const SIGNER_SECRET_VARS = [
  'EXECUTOR_PRIVATE_KEY',
  'SIGNER_KMS_KEY_ID',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
] as const;

const bool = z.preprocess(
  (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v),
  z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1'),
);
const urlList = z
  .string()
  .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
  .pipe(z.array(z.url()).min(1));
const bps = z.coerce.number().int().min(0).max(10_000);

/** Optional number: empty string or unset = undefined. */
const optNum = <T extends z.ZodTypeAny>(t: T) => z.preprocess((v) => (v === '' ? undefined : v), t.optional());
const usd = z.coerce.number().nonnegative();
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

const engineSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),

  /** Master safety switch. Defaults to true: you must opt in to live broadcasting. */
  DRY_RUN: bool.default(true),
  ENABLED_CHAINS: z
    .string()
    .default('base,arbitrum')
    .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean) as ChainKey[]),

  // --- signer IPC (the engine only knows where the socket is, never the key) ---
  SIGNER_SOCKET_PATH: z.string().default('/run/arbitron/signer.sock'),

  // --- strategy toggles ---
  STRATEGY_CROSS_DEX: bool.default(true),
  STRATEGY_TRIANGULAR: bool.default(true),
  /** 4-hop loops (A->B->C->D->A). Used only if the deployed executor accepts them (checked at startup). */
  STRATEGY_4HOP: bool.default(true),
  STRATEGY_LIQUIDATION: bool.default(true),
  STRATEGY_ERC4626: bool.default(true),
  STRATEGY_V4_HOOK_SNIPE: bool.default(false),
  STRATEGY_INTENT_HEDGE: bool.default(false),

  // --- profitability & risk ---
  MIN_PROFIT_USD: z.coerce.number().min(0).max(10_000).default(2),
  MAX_TRADE_USD: z.coerce.number().min(0).max(10_000_000).default(100_000),
  MAX_SLIPPAGE_BPS: z.coerce.number().int().min(0).max(500).default(30),
  /**
   * Share of the edge given to the tip. Clamped to 10-60%: field notes §1/§2.4 — above ~60% a won
   * race leaves almost nothing.
   */
  PRIORITY_FEE_MAX_PROFIT_SHARE_BPS: z.coerce.number().int().min(1_000).max(6_000).default(5_000),
  /** edge-share (current) | all-in (base fee counts toward the share; field notes §2.2). */
  TIP_MODE: z.enum(['edge-share', 'all-in']).default('all-in'),
  /** Bid per gas actually burnt on recent fills (median of last 20) rather than eth_estimateGas. */
  USE_MEASURED_GAS: bool.default(true),
  /** Automatic pre-swap price-check band (± price bps). 0 = off. */
  PRICE_CHECK_TOLERANCE_BPS: z.coerce.number().min(0).max(200).default(10),
  /**
   * Tip cap for trades without an on-chain price check (routes with no V3-style pool), field notes
   * §2.6. 0.5 gwei = 10x below the normal 5 gwei cap: on a 500k-gas trade at most ~$0.36 of tip
   * instead of ~$3.60. Revisit with race-meter data. Set equal to MAX_PRIORITY_FEE_GWEI to disable.
   */
  UNCHECKED_MAX_PRIORITY_FEE_GWEI: z.preprocess((v) => (v === '' ? undefined : v), z.coerce.number().min(0).max(50).optional().default(0.5)),
  // --- per-trade tip policy (TODO §4; Base only; each is off when unset, so bids stay as today) ---
  /** Share of the edge when a rival filled one of the route's pools within TIP_CONTESTED_WINDOW_MIN. */
  TIP_SHARE_CONTESTED_BPS: optNum(z.coerce.number().int().min(1_000).max(6_000)),
  /** Share of the edge when no rival filled those pools within the window. */
  TIP_SHARE_QUIET_BPS: optNum(z.coerce.number().int().min(1_000).max(6_000)),
  TIP_CONTESTED_WINDOW_MIN: z.coerce.number().int().min(1).max(1_440).default(60),
  /** Skip a race when rivals on its pools paid more than this % of gross at that gap size (median, 7 days). */
  RIVAL_SKIP_COST_PCT: optNum(z.coerce.number().min(10).max(100)),
  /** Tip tiers: below MID gap the cap is FLOOR, below BIG gap it is MID, above it MAX_PRIORITY_FEE_GWEI. Needs all four. */
  TIP_TIER_MID_GAP_USD: optNum(z.coerce.number().min(0)),
  TIP_TIER_BIG_GAP_USD: optNum(z.coerce.number().min(0)),
  TIP_TIER_FLOOR_GWEI: optNum(z.coerce.number().min(0).max(50)),
  TIP_TIER_MID_GWEI: optNum(z.coerce.number().min(0).max(50)),
  /** Separate tip cap for quiet hours, TIP_NIGHT_HOURS_UTC as "start-end" (e.g. 0-6). */
  TIP_NIGHT_CAP_GWEI: optNum(z.coerce.number().min(0).max(50)),
  TIP_NIGHT_HOURS_UTC: z.string().regex(/^\d{1,2}-\d{1,2}$/).default('0-6'),
  /** Daily summary only: the share of the day's net shown as set aside for gas and hosting. 0 hides the line. Moves no money. */
  RUNNING_COSTS_POT_PCT: z.coerce.number().min(0).max(100).default(10),
  /** Trades in flight per chain (field notes §4.6). Nonces are still allocated one at a time. */
  MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(3).default(2),
  /** Kill switch: LIVE=0 stops all live sending. Also: touch $KILL_SWITCH_FILE. */
  LIVE: bool.default(true),
  KILL_SWITCH_FILE: z.string().default('./var/KILL'),
  /** Simulated profit above this % of notional on a major pair is treated as a poisoned pool. */
  SANITY_MAX_PROFIT_BPS: z.coerce.number().int().min(10).max(5_000).default(1_000),
  QUOTE_TTL_MS: z.coerce.number().int().positive().default(1_000),

  // --- transaction policy (mirrors, and must not exceed, the signer's own caps) ---
  // Every money/speed setting has a hard range; an out-of-range value stops the boot with an error
  // rather than being silently clamped, so a typo can't quietly change what we pay.
  MAX_PRIORITY_FEE_GWEI: z.coerce.number().min(0).max(50).default(5),
  MAX_FEE_GWEI: z.coerce.number().min(0.001).max(500).default(50),
  MIN_PRIORITY_FEE_GWEI: z.coerce.number().min(0).max(5).default(0),
  GAS_BUFFER_BPS: z.coerce.number().int().min(500).max(10_000).default(2_500),
  /** Plan.deadline = now + this. The signer refuses plans more than SIGNER_MAX_DEADLINE_SEC ahead. */
  TX_DEADLINE_SEC: z.coerce.number().int().min(2).max(120).default(10),
  /** Re-bid (+12.5%) if not included after this long. */
  TX_REPLACE_AFTER_MS: z.coerce.number().int().min(200).max(60_000).default(1_500),
  TX_MAX_BUMPS: z.coerce.number().int().min(0).max(10).default(3),
  /** Give up (and trip the breaker) if the nonce is still not cleared after this long. */
  TX_STUCK_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(600_000).default(30_000),

  // --- circuit breakers ---
  CB_REVERT_RATE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.3),
  CB_REVERT_WINDOW: z.coerce.number().int().positive().default(20),
  CB_DAILY_GAS_CAP_USD: usd.default(50),
  CB_DAILY_DRAWDOWN_CAP_USD: usd.default(100),
  /** A fault-rate halt clears itself after this many minutes, once per UTC day (0 = only /resume). */
  CB_FAULT_COOLDOWN_MIN: z.coerce.number().int().min(0).max(1_440).default(60),
  /** Pause briefly after this many consecutive lost races/faults to stop bleeding gas during lag (0 = off). */
  CB_MAX_CONSECUTIVE_LOSSES: z.coerce.number().int().min(0).max(100).default(6),
  /** Minutes before a consecutive-loss pause clears itself (0 = manual /resume). */
  CB_LOSS_STREAK_COOLDOWN_MIN: z.coerce.number().int().min(0).max(1_440).default(5),
  /** Halt if a single landed trade loses more than this USD (0 = off). */
  CB_MAX_SINGLE_TRADE_LOSS_USD: z.coerce.number().min(0).max(1_000).default(2),
  /** Persist breaker counters across restarts (recommended in production). */
  CB_STATE_DIR: z.string().optional(),

  // --- simulation ---
  /** revm: optional local sidecar (src/sim/revmSidecar.ts), eth_call fallback; ignored on Arbitrum. */
  SIM_BACKEND: z.enum(['eth_call', 'revm']).default('eth_call'),
  REVM_SIDECAR_SOCKET: z.string().default('/run/arbitron/revm.sock'),

  // --- monitoring ---
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  /** Telegram control panel (/status, /today, /last, /pause, /resume). Needs the token and chat id. */
  TELEGRAM_CONTROL: bool.default(true),
  /** false: /pause still works from Telegram, but resuming must be done in Railway. */
  TELEGRAM_ALLOW_RESUME: bool.default(true),
  ALERT_WEBHOOK_URL: z.url().optional(),
  LOW_GAS_BALANCE_ETH: z.coerce.number().positive().default(0.001),
  /** Trade ledger CSV directory (defaults to CB_STATE_DIR/ledger; unset both = no ledger). */
  LEDGER_DIR: z.string().optional(),
  /** Dead-man's-switch URL pinged every HEARTBEAT_MS while healthy (e.g. healthchecks.io). */
  HEARTBEAT_URL: z.url().optional(),
  HEARTBEAT_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(60_000),
  /** Same alert at most once per this many ms. */
  ALERT_COOLDOWN_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(1_800_000),
  /** Liquidations: the "hot" count in /status (borrowers under this HF). */
  LIQ_HOT_HF: z.coerce.number().min(1).max(2).default(1.05),
  /**
   * How often the liquidation workers look for work (borrowers that acted, a due price check). A
   * tick with nothing to do sends nothing. Borrowers are re-read only after their own events or a
   * price move that could push them under 1 (13 Dec), not on this timer.
   */
  LIQ_HOT_SWEEP_MS: z.coerce.number().int().min(200).max(60_000).default(1_000),
  /** Full re-read of every borrower: only a safety net now (was every 60 s before 13 Dec). */
  LIQ_SWEEP_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(1_800_000),
  /** First-run borrower index depth (free nodes keep ~10 days of logs). */
  LIQ_LOOKBACK_BLOCKS: z.coerce.number().int().min(1_000).max(500_000_000).default(4_000_000),
  LIQ_LOG_SPAN: z.coerce.number().int().min(100).max(10_000_000).default(50_000),
  /** Optional separate endpoint for the borrower index (deeper log history, e.g. a free-tier key). */
  LIQ_LOGS_RPC_URL: z.url().optional(),
  /** Race meter (rival fills, missed gaps). Reads receipts of multi-pool txs on our pools. */
  RACE_METER: bool.default(true),
  /**
   * Morpho Blue liquidations (TODO 15 Dec §2). Off by default: needs the 12 Dec executor (with
   * morpho()), and the TODO asks for 2-3 days of dry run before going live with it.
   */
  STRATEGY_MORPHO_LIQUIDATION: bool.default(false),
  /**
   * Arbitrum sequencer feed, measured only (TODO 15 Dec §6): how much earlier our pools' swaps
   * appear there than in blocks. Read-only; unset = off. Suggested: wss://arb1-feed.arbitrum.io/feed
   */
  ARBITRUM_SEQUENCER_FEED_URL: z.string().url().optional(),
  /**
   * TODO §6 steps 2-3: apply flagged feed transactions to our pool copies ahead of their block and
   * trade behind them (simulated after them). Needs ARBITRUM_SEQUENCER_FEED_URL and an RPC with
   * eth_simulateV1. Off by default: the feed is then only measured.
   */
  ARBITRUM_FEED_TRADING: bool.default(false),
  /**
   * Feed trades skip the second check (the simulation of our trade after the feed swap) and send
   * on the engine's own price, saving one RPC round trip. The contract's price checks and profit
   * floor still refuse any losing trade; a miss costs only gas. Stops for the rest of the UTC day
   * once reverted fast trades have cost FEED_FAST_MAX_REVERT_USD_PER_DAY in gas.
   */
  FEED_FAST_SEND: bool.default(true),
  /**
   * Pure zero-RPC local feed prediction: decode sequencer feed swaps locally and never call
   * eth_simulateV1 on the RPC. Defaults to false now that FEED_SIM_SELECTIVE=true and
   * FEED_MAX_SIMS_PER_MIN=6 cap Alchemy eth_simulateV1 to ~5-15 CU/s on big aggregator swaps only.
   * Set FEED_LOCAL_ONLY=true for strict 0-CU local-only mode.
   */
  FEED_LOCAL_ONLY: bool.default(false),
  /**
   * Only run eth_simulateV1 fallback on large swaps hitting known DEX routers/aggregators
   * (Odos, 1inch, Kyber, 0x, ParaSwap, UniversalRouter, etc.) instead of every small feed tx.
   */
  FEED_SIM_SELECTIVE: bool.default(true),
  /** Minimum native ETH value (in ETH) for a swap to qualify for selective eth_simulateV1 (default 0.25 ETH). */
  FEED_SIM_MIN_ETH: z.coerce.number().min(0).max(1_000).default(0.25),
  /** Minimum gas limit for an ERC-20 aggregator swap to qualify for selective eth_simulateV1 (default 400,000). */
  FEED_SIM_MIN_GAS: z.coerce.number().int().min(21_000).max(30_000_000).default(400_000),
  /**
   * Skip pre-flight eth_call simulation on block-triggered opportunities too (sends on exact local
   * math with on-chain price checks + minProfit floor, bounded by FEED_FAST_MAX_REVERT_USD_PER_DAY).
   */
  FAST_SEND_BLOCK: bool.default(false),
  /**
   * Allow fast-send on mixed / Uniswap V4 / V2 routes (still attaches V3 price checks where present
   * and enforces minProfit on-chain + daily revert budget). Useful on Arbitrum where ~70% of arb uses V4.
   */
  FAST_SEND_ALLOW_UNCHECKED: bool.default(false),
  /** Feed swaps replayed at once; more are skipped while busy (14 Dec: ~1/3 skipped at 4). */
  FEED_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(64).default(12),
  /** Hard rate cap on paid eth_simulateV1 fallback calls/min (default 6 = <=25 CU/s burst, ~5-12 CU/s avg; 0 = unlimited). */
  FEED_MAX_SIMS_PER_MIN: z.coerce.number().int().min(0).max(600).default(6),
  FEED_FAST_MAX_REVERT_USD_PER_DAY: z.coerce.number().min(0).max(100).default(0.5),
  /** Open a separate chain-wide swap WebSocket for RaceMeter (false by default to avoid heavy WS load). */
  RACE_SWAP_STREAM: bool.default(false),
  /** Allow metered provider WebSockets (Alchemy/Infura/QuickNode) for ChainWatcher; false diverts to free public WSS. */
  ALLOW_METERED_WS: bool.default(false),
  /** Receipt reads per minute for the race meter (it never competes with trading beyond this). */
  RACE_MAX_RECEIPTS_PER_MIN: z.coerce.number().int().min(1).max(3_000).default(120),
  /** Rival fills at or above this gross USD get a missed-gap record. */
  RACE_MISSED_MIN_USD: z.coerce.number().min(0).max(1_000_000).default(1),
  /** Head older than this many ms triggers a "data stale" alert. */
  ALERT_STALE_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(60_000),
  METRICS_PORT: z.coerce.number().int().positive().default(9464),

  // --- Phase 4: watcher / engine ---
  /** Pools need at least this much USD depth for a 1% price move to be tracked. */
  MIN_POOL_DEPTH_USD: z.coerce.number().min(0).max(10_000_000).default(1_000),
  /** Deepest N pools per chain are tracked. */
  MAX_POOLS: z.coerce.number().int().min(2).max(1_000).default(150),
  /** Tick bitmap words loaded each side of the price (1 word = 256 tick spacings). */
  TICK_WINDOW_WORDS: z.coerce.number().int().min(1).max(4).default(2),
  /** Drift check: every pool's price/liquidity/fees; a pool that disagrees is re-read in full. */
  RECONCILE_MS: z.coerce.number().int().min(5_000).max(600_000).default(30_000),
  /** Full re-read of every pool, ticks too (the heavy one: ~3.5 MB a time on Arbitrum). */
  RECONCILE_FULL_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(600_000),
  /** HTTP polling interval when a chain has no WebSocket URL. 0 = the chain's block time. */
  POLL_MS: z.coerce.number().int().min(0).max(60_000).default(0),
  /** Adaptive quiet-market HTTP polling interval (ms) when no pool activity occurs (default 4 s). */
  QUIET_POLL_MS: z.coerce.number().int().min(500).max(60_000).default(4_000),
  /** Main node monthly CU limit (default 30,000,000 for Alchemy Free tier; 0 = unlimited). */
  RPC_MONTHLY_CU_LIMIT: z.coerce.number().int().min(0).max(10_000_000_000).default(30_000_000),
  /** Share of remaining monthly CU spread evenly across remaining UTC days in the month (default 0.95). */
  RPC_BUDGET_UTILIZATION: z.coerce.number().min(0.1).max(1).default(0.95),
  /** Consecutive main-node failures before switching to public fallback nodes (default 2). */
  RPC_FAILOVER_THRESHOLD: z.coerce.number().int().min(1).max(20).default(2),
  /** Cooldown before retrying main node after consecutive failures (default 60,000 ms). */
  RPC_FAILOVER_COOLDOWN_MS: z.coerce.number().int().min(5_000).max(600_000).default(60_000),
  /** How often the bot logs the `node budget: ...` line in Railway logs (default 60,000 ms). */
  RPC_BUDGET_LOG_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(60_000),
  /** Automatically top up secondary public RPCs from built-in free endpoints per chain (default true). */
  RPC_INCLUDE_PUBLIC_FALLBACKS: bool.default(true),
  FLASH_REFRESH_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(60_000),
  PRICE_REFRESH_MS: z.coerce.number().int().min(5_000).max(3_600_000).default(60_000),
  STATUS_EVERY_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(30_000),
  MAX_CYCLES: z.coerce.number().int().min(1).max(200_000).default(20_000),
  /** Use Aave V3 (paid flash, fee read on chain) when v4/Balancer cannot lend enough. */
  AAVE_FLASH_FALLBACK: bool.default(true),
  /** Screening gas estimate (the broadcaster uses measured gas): base + per hop. */
  ENGINE_GAS_BASE: z.coerce.number().int().min(21_000).max(2_000_000).default(150_000),
  ENGINE_GAS_PER_HOP: z.coerce.number().int().min(10_000).max(1_000_000).default(130_000),
  /** Reject simulated routes exceeding this gas (blocks malformed V3 tick-traversal pools; 0 = off). */
  MAX_ROUTE_GAS: z.coerce.number().int().min(0).max(30_000_000).default(1_200_000),
  /** Immediate follow-up re-evals on the same corridor after a winning fill (0 = off). */
  CHASE_MAX_PER_WIN: z.coerce.number().int().min(0).max(20).default(4),
  /** Minimum delay (ms) between chase follow-up evaluations on the same corridor. */
  CHASE_COOLDOWN_MS: z.coerce.number().int().min(0).max(10_000).default(250),
});

export type EngineEnv = z.infer<typeof engineSchema> & {
  chains: Partial<Record<ChainKey, ChainRuntimeEnv>>;
};

export interface ChainRuntimeEnv {
  httpUrls: string[];
  /** Zero or more WebSocket feeds; first copy of each head/log wins. Empty = HTTP polling. */
  wsUrls: string[];
  privateTxUrl?: string;
  /** Deployed UnifiedExecutor address (set after Phase 2 deployment). */
  executor?: `0x${string}`;
  /** Public address of the execution wallet (no key). */
  executionWallet?: `0x${string}`;
  /** <CHAIN>_TOKENS: watch only these registry symbols on this chain (empty = all). */
  tokens?: string[];
}

export function assertNoSignerSecrets(env: NodeJS.ProcessEnv = process.env): void {
  const leaked = SIGNER_SECRET_VARS.filter((k) => env[k] !== undefined && env[k] !== '');
  if (leaked.length) {
    throw new Error(
      `Refusing to start: signer secrets visible to the engine process (${leaked.join(', ')}). ` +
        'Move them to .env.signer, which only the signer daemon loads.',
    );
  }
}

export function loadEngineEnv(env: NodeJS.ProcessEnv = process.env): EngineEnv {
  assertNoSignerSecrets(env);
  const base = engineSchema.parse(env);

  const chains: EngineEnv['chains'] = {};
  for (const key of base.ENABLED_CHAINS) {
    const cfg = CHAINS[key];
    if (!cfg) throw new Error(`ENABLED_CHAINS contains unknown chain "${key}"`);
    if (!cfg.enabled) {
      throw new Error(`Chain "${key}" is a ${cfg.status} and disabled in chains.ts; verify it before enabling.`);
    }
    const upper = key.toUpperCase();
    const parsed = z
      .object({
        http: urlList,
        ws: z
          .string()
          .default('')
          .transform((v) => v.split(',').map((x) => x.trim()).filter(Boolean))
          .pipe(z.array(z.string().regex(/^wss?:\/\//, 'must be a ws:// or wss:// URL'))),
        priv: z.url().optional(),
        executor: address.optional(),
        wallet: address.optional(),
      })
      .parse({
        http: env[cfg.rpcEnv.http],
        ws: env[cfg.rpcEnv.ws],
        priv: cfg.rpcEnv.privateTx ? env[cfg.rpcEnv.privateTx] || undefined : undefined,
        executor: env[`${upper}_EXECUTOR_ADDRESS`] || undefined,
        wallet: env[`${upper}_EXECUTION_WALLET`] || undefined,
      });
    chains[key] = {
      httpUrls: parsed.http,
      wsUrls: parsed.ws,
      privateTxUrl: parsed.priv,
      executor: parsed.executor as `0x${string}` | undefined,
      executionWallet: parsed.wallet as `0x${string}` | undefined,
      tokens: (env[`${upper}_TOKENS`] ?? '').split(',').map((x) => x.trim()).filter(Boolean),
    };
    if (parsed.executor && isRetiredExecutor(key, parsed.executor as `0x${string}`)) {
      throw new Error(`${upper}_EXECUTOR_ADDRESS ${parsed.executor} is a retired executor (src/config/registry/retired.ts)`);
    }
    if (!base.DRY_RUN && !parsed.executor) {
      throw new Error(`DRY_RUN=false requires ${upper}_EXECUTOR_ADDRESS`);
    }
  }
  return { ...base, chains };
}
