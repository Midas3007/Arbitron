/**
 * Engine entry point: per enabled chain, build the pool universe, start the watcher (WebSocket
 * feeds, or HTTP polling), the route engine, and the broadcaster.
 *
 * Modes (per chain), from safest:
 *   - watch-only: no executor address (or no execution wallet) configured. Opportunities are logged,
 *     nothing is simulated or sent. Works with any public RPC.
 *   - dry run (DRY_RUN=true, the default): every opportunity is fully assessed (eth_call simulation,
 *     gas, L1 fee, bid) and logged; nothing is signed.
 *   - live (DRY_RUN=false): signed by the signer daemon over its Unix socket and sent.
 *
 * Never sees a private key: loadEngineEnv() refuses to start if one is in the environment.
 */
import { CHAINS } from './config/chains.js';
import { loadEngineEnv, type EngineEnv } from './config/env.js';
import { TOKENS } from './config/registry/tokens.js';
import { FLASH_LOAN_WATERFALL, getProtocols } from './config/registry/venues.js';
import type { ChainKey, TokenInfo } from './config/types.js';
import { broadcasterConfigFromEnv } from './core/broadcasterConfig.js';
import { CircuitBreaker } from './core/circuitBreaker.js';
import { makeKillSwitch } from './core/killSwitch.js';
import { NonceManager } from './core/nonceManager.js';
import { makePublicClient } from './core/rpc.js';
import { TxBroadcaster, type ExecutionRequest } from './core/txBroadcaster.js';
import { Engine, type Submitter } from './engine/engine.js';
import { FlashBook } from './engine/flash.js';
import { SignerClient } from './signer/client.js';
import { EthCallSimulator } from './sim/simulator.js';
import { createLogger, type Logger } from './utils/logger.js';
import { ChainWatcher } from './watcher/chainWatcher.js';
import { PollFeed, WsFeed, type Feed } from './watcher/feeds.js';
import { buildUniverse, derivePoolPrices, refreshOraclePrices } from './watcher/universe.js';

/** Logs what it would have submitted; used when no executor/wallet is configured. */
class WatchOnlySubmitter implements Submitter {
  constructor(private readonly log: Logger) {}
  async submit(req: ExecutionRequest): Promise<{ status: string; reason?: string }> {
    this.log.debug({ id: req.id }, 'watch-only: not simulated or sent');
    return { status: 'skipped', reason: 'watch-only' };
  }
}

interface Running {
  stop(): void;
}

async function startChain(key: ChainKey, env: EngineEnv, log: Logger): Promise<Running> {
  const cfg = CHAINS[key];
  const rt = env.chains[key]!;
  const clog = log.child({ chain: key });
  const client = makePublicClient(key, rt.httpUrls, 5_000);
  const protocols = getProtocols(key);
  const tokens: readonly TokenInfo[] = TOKENS[key];

  const universe = await buildUniverse({
    client,
    protocols,
    tokens,
    weth: cfg.wrappedNative,
    oracle: protocols.aaveV3?.oracle,
    minDepthUsd: env.MIN_POOL_DEPTH_USD,
    maxPools: env.MAX_POOLS,
    windowWords: env.TICK_WINDOW_WORDS,
    logger: clog,
  });
  const prices = universe.prices;

  const watcher = new ChainWatcher({
    chain: cfg,
    client,
    protocols,
    pools: universe.pools,
    logger: clog,
    windowWords: env.TICK_WINDOW_WORDS,
    reconcileMs: env.RECONCILE_MS,
    makeFeeds: (handlers) => {
      const feeds: Feed[] = rt.wsUrls.map(
        (url, i) => new WsFeed({ url, label: `ws${i}`, handlers, logger: clog, staleMs: Math.max(cfg.maxHeadAgeMs, 3_000) }),
      );
      if (feeds.length === 0) {
        feeds.push(new PollFeed({ client, label: 'http-poll', handlers, logger: clog, intervalMs: env.POLL_MS || cfg.blockTimeMs }));
      }
      return feeds;
    },
  });

  const hubs = tokens.filter((t) => t.hub).map((t) => t.address);
  const flash = new FlashBook(client, FLASH_LOAN_WATERFALL[key], hubs, cfg.wrappedNative, clog, env.AAVE_FLASH_FALLBACK);
  await flash.refresh();

  let submitter: Submitter;
  let mode: 'watch-only' | 'dry-run' | 'live';
  let broadcaster: TxBroadcaster | undefined;
  if (!rt.executor || !rt.executionWallet) {
    mode = 'watch-only';
    submitter = new WatchOnlySubmitter(clog);
  } else {
    mode = env.DRY_RUN ? 'dry-run' : 'live';
    const signer = env.DRY_RUN ? undefined : new SignerClient(env.SIGNER_SOCKET_PATH);
    if (signer) {
      const addr = await signer.address();
      if (addr.toLowerCase() !== rt.executionWallet.toLowerCase()) {
        throw new Error(`signer address ${addr} != ${key.toUpperCase()}_EXECUTION_WALLET ${rt.executionWallet}`);
      }
    }
    broadcaster = new TxBroadcaster({
      chain: cfg,
      client,
      simulator: new EthCallSimulator(client),
      prices,
      breaker: new CircuitBreaker({
        revertRateThreshold: env.CB_REVERT_RATE_THRESHOLD,
        revertWindow: env.CB_REVERT_WINDOW,
        dailyGasCapUsd: env.CB_DAILY_GAS_CAP_USD,
        dailyDrawdownCapUsd: env.CB_DAILY_DRAWDOWN_CAP_USD,
        sanityMaxProfitBps: env.SANITY_MAX_PROFIT_BPS,
        stateFile: env.CB_STATE_DIR ? `${env.CB_STATE_DIR}/breaker-${key}.json` : undefined,
      }),
      executor: rt.executor,
      wallet: rt.executionWallet,
      cfg: broadcasterConfigFromEnv(env),
      logger: clog,
      signer,
      nonces: signer ? new NonceManager(client, rt.executionWallet, env.MAX_IN_FLIGHT) : undefined,
      privateTxUrl: rt.privateTxUrl,
      publicTxUrls: rt.httpUrls,
      killSwitch: makeKillSwitch(process.env, env.KILL_SWITCH_FILE),
    });
    submitter = broadcaster;
  }

  const engine = new Engine({
    chain: cfg,
    watcher,
    prices,
    tokens,
    flash,
    submitter,
    logger: clog,
    cfg: {
      minProfitUsd: env.MIN_PROFIT_USD,
      maxTradeUsd: env.MAX_TRADE_USD,
      crossDex: env.STRATEGY_CROSS_DEX,
      triangular: env.STRATEGY_TRIANGULAR,
      maxCycles: env.MAX_CYCLES,
      deadlineSec: env.TX_DEADLINE_SEC,
      gasBase: env.ENGINE_GAS_BASE,
      gasPerHop: env.ENGINE_GAS_PER_HOP,
      sanityMaxProfitBps: env.SANITY_MAX_PROFIT_BPS,
      maxSubmitPerUpdate: env.MAX_IN_FLIGHT,
    },
  });
  engine.start();
  watcher.start();

  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => unknown) => {
    const t = setInterval(() => void Promise.resolve(fn()).catch((e) => clog.warn({ err: (e as Error).message.split('\n')[0] }, 'periodic task failed')), ms);
    timers.push(t);
  };
  every(env.FLASH_REFRESH_MS, () => flash.refresh());
  every(env.PRICE_REFRESH_MS, async () => {
    await refreshOraclePrices(client, protocols.aaveV3?.oracle, tokens, prices);
    derivePoolPrices([...watcher.pools.values()], tokens, prices);
  });
  // 30 s status line (field notes §7): is it alive, is the data fresh, is it finding anything.
  every(env.STATUS_EVERY_MS, () => {
    const pools = [...watcher.pools.values()];
    clog.info(
      {
        mode,
        head: watcher.head?.number,
        headAgeMs: Math.round(watcher.headAgeMs()),
        feedsUp: watcher.stats.feedsUp,
        pools: pools.length,
        fresh: pools.filter((p) => watcher.isFresh(p)).length,
        watcher: watcher.stats,
        engine: engine.stats,
      },
      'status',
    );
  });

  clog.info({ mode, pools: universe.pools.length, cycles: engine.index.cycles.length, feeds: rt.wsUrls.length || 'http-poll' }, 'chain started');
  return {
    stop: () => {
      for (const t of timers) clearInterval(t);
      watcher.stop();
    },
  };
}

async function main(): Promise<void> {
  const env = loadEngineEnv();
  const log = createLogger('engine', env.LOG_LEVEL);
  log.info({ chains: Object.keys(env.chains), dryRun: env.DRY_RUN }, 'arbitron engine starting');
  const running = await Promise.all((Object.keys(env.chains) as ChainKey[]).map((k) => startChain(k, env, log)));
  const shutdown = (sig: string) => {
    log.info({ sig }, 'shutting down');
    for (const r of running) r.stop();
    // Give in-flight sends a moment to log their outcome; nonces are re-read from chain on start.
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error('engine failed to start:', (e as Error).message);
  process.exit(1);
});
