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

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');
const urlList = z
  .string()
  .transform((s) => s.split(',').map((x) => x.trim()).filter(Boolean))
  .pipe(z.array(z.url()).min(1));
const bps = z.coerce.number().int().min(0).max(10_000);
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
  STRATEGY_LIQUIDATION: bool.default(false),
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
  /** Persist breaker counters across restarts (recommended in production). */
  CB_STATE_DIR: z.string().optional(),

  // --- simulation ---
  SIM_BACKEND: z.enum(['eth_call', 'revm', 'local']).default('eth_call'),
  REVM_SIDECAR_SOCKET: z.string().default('/run/arbitron/revm.sock'),

  // --- monitoring ---
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  ALERT_WEBHOOK_URL: z.url().optional(),
  LOW_GAS_BALANCE_ETH: z.coerce.number().positive().default(0.02),
  METRICS_PORT: z.coerce.number().int().positive().default(9464),
});

export type EngineEnv = z.infer<typeof engineSchema> & {
  chains: Partial<Record<ChainKey, ChainRuntimeEnv>>;
};

export interface ChainRuntimeEnv {
  httpUrls: string[];
  wsUrl: string;
  privateTxUrl?: string;
  /** Deployed UnifiedExecutor address (set after Phase 2 deployment). */
  executor?: `0x${string}`;
  /** Public address of the execution wallet (no key). */
  executionWallet?: `0x${string}`;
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
        ws: z.string().regex(/^wss?:\/\//, 'must be a ws:// or wss:// URL'),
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
      wsUrl: parsed.ws,
      privateTxUrl: parsed.priv,
      executor: parsed.executor as `0x${string}` | undefined,
      executionWallet: parsed.wallet as `0x${string}` | undefined,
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
