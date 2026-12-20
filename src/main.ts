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
import { applyExecutorGate, executorAcceptsFourHop } from './config/executorGate.js';
import { FeedSpeculator } from './watcher/feedSpeculator.js';
import { LocalSwapDecoder } from './watcher/localSwapDecoder.js';
import { SequencerFeedMeter } from './watcher/sequencerFeed.js';
import { MorphoWorker } from './workers/morphoWorker.js';
import { OpL1FeeCache } from './core/gas.js';
import { makeKillSwitch } from './core/killSwitch.js';
import { NonceManager } from './core/nonceManager.js';
import { isMeteredProviderUrl, makePublicClient, makeTieredClients, mergeTxUrls, selectWatcherWsUrls, SEQUENCER_TX_URLS, startSequencerWarmer } from './core/rpc.js';
import { RpcBudgetTracker } from './core/rpcBudget.js';
import { TxBroadcaster, type ExecutionRequest } from './core/txBroadcaster.js';
import { Engine, type Submitter } from './engine/engine.js';
import { FlashBook } from './engine/flash.js';
import { SignerClient } from './signer/client.js';
import { RevmSidecarSimulator } from './sim/revmSidecar.js';
import { EthCallSimulator, type Simulator } from './sim/simulator.js';
import { Alerter, redact, startHeartbeat } from './monitoring/alerts.js';
import { TradeLedger } from './monitoring/ledger.js';
import { RaceMeter } from './monitoring/raceMeter.js';
import { formatDaily } from './monitoring/summary.js';
import { TelegramControl, type ChainView } from './monitoring/telegramControl.js';
import { TradeMonitor } from './monitoring/tradeMonitor.js';
import { createLogger, scrubUrls, type Logger } from './utils/logger.js';
import { LiquidationWorker } from './workers/liquidationWorker.js';
import { ChainWatcher } from './watcher/chainWatcher.js';
import { PollFeed, WsFeed, type Feed } from './watcher/feeds.js';
import { buildUniverse, derivePoolPrices, refreshOraclePrices } from './watcher/universe.js';
import { parseAbi, zeroAddress, type Address } from 'viem';

const OWNERSHIP_ABI = parseAbi(['function owner() view returns (address)', 'function pendingOwner() view returns (address)', 'function isOperator(address) view returns (bool)']);

/** Logs what it would have submitted; used when no executor/wallet is configured. */
class WatchOnlySubmitter implements Submitter {
  constructor(private readonly log: Logger) {}
  async submit(req: ExecutionRequest): Promise<{ status: string; reason?: string }> {
    this.log.debug({ id: req.id }, 'watch-only: not simulated or sent');
    return { status: 'skipped', reason: 'watch-only' };
  }
}

interface Running {
  key: ChainKey;
  mode: string;
  pools: number;
  /** Fresh head within ALERT_STALE_MS: used by the heartbeat. */
  healthy(): boolean;
  /** Read-only view for the Telegram control panel. */
  view: ChainView;
  stop(): void;
}

async function startChain(key: ChainKey, env: EngineEnv, log: Logger, alerter: Alerter, rpcBudget: RpcBudgetTracker): Promise<Running> {
  const cfg = CHAINS[key];
  const rt = env.chains[key]!;
  const clog = log.child({ chain: key });
  // Tiered RPC routing:
  //  - critical (client): pre-send simulation, nonces, and tx broadcast always try the main node first.
  //  - scan (scanClient): price scans & feed speculation use main node while daily CU budget remains, then public nodes.
  //  - background (bgClient): pool watcher, safety checks, discovery, reconcile, race meter, and liquidations use free public nodes.
  const rpc = makeTieredClients({
    chain: key,
    urls: rt.httpUrls,
    budget: rpcBudget,
    includeDefaultPublic: env.RPC_INCLUDE_PUBLIC_FALLBACKS,
    logger: clog,
  });
  const client = rpc.critical;
  const scanClient = rpc.scan;
  const bgClient = rpc.background;
  const wsSelection = selectWatcherWsUrls(key, rt.wsUrls, {
    allowMeteredWs: env.ALLOW_METERED_WS,
    includeDefaultPublic: env.RPC_INCLUDE_PUBLIC_FALLBACKS,
  });
  const watcherWsUrls = wsSelection.wsUrls;
  const secondaryWs = wsSelection.raceSwapWs;
  if (wsSelection.strippedMetered > 0) {
    clog.info(
      { strippedMeteredWs: wsSelection.strippedMetered, publicWsFeeds: watcherWsUrls.length },
      'metered WebSocket(s) diverted to free public WS feeds to protect CU quota (set ALLOW_METERED_WS=true to override)',
    );
  }
  // Only what the deployed executor allows: registry additions wait for the owner's setTokens /
  // setVenue call, then go live on the next restart.
  const gate = await applyExecutorGate(bgClient, rt.executor, TOKENS[key], getProtocols(key));
  if (gate.droppedTokens.length || gate.droppedVenues.length) {
    clog.warn({ tokens: gate.droppedTokens, venues: gate.droppedVenues }, 'not allowed on the executor yet (owner setTokens / setVenue); left out until then');
  }
  const protocols = gate.protocols;
  // Morpho flash loans need an executor built with Morpho support (12 Dec contract change).
  const waterfall = FLASH_LOAN_WATERFALL[key].filter((s) => s.kind !== 'morphoBlue' || gate.morpho);
  // <CHAIN>_TOKENS narrows a chain to a few tokens (e.g. Base FX only), which keeps its data use small.
  const only = rt.tokens?.length ? new Set(rt.tokens.map((x) => x.toLowerCase())) : null;
  if (only) {
    const unknown = rt.tokens!.filter((x) => !TOKENS[key].some((t) => t.symbol.toLowerCase() === x.toLowerCase()));
    if (unknown.length) clog.warn({ unknown }, `${key.toUpperCase()}_TOKENS lists symbols not in the registry; ignored`);
  }
  const tokens: readonly TokenInfo[] = only ? gate.tokens.filter((t) => only.has(t.symbol.toLowerCase())) : gate.tokens;
  if (only) clog.info({ tokens: tokens.map((t) => t.symbol) }, 'token list narrowed by env');
  // 4-hop loops only if the deployed executor accepts them (older ones reject anything but 3 hops).
  const fourHop = env.STRATEGY_4HOP && (await executorAcceptsFourHop(bgClient, rt.executor, rt.executionWallet, tokens));
  if (env.STRATEGY_4HOP && !fourHop) clog.warn('4-hop loops off: the executor does not accept them (redeploy needed)');

  const universe = await buildUniverse({
    client: bgClient,
    protocols,
    // A narrowed chain still prices the wrapped native token (gas costs), without watching its pools.
    tokens: only && !tokens.some((t) => t.address.toLowerCase() === cfg.wrappedNative.toLowerCase())
      ? [...tokens, ...gate.tokens.filter((t) => t.address.toLowerCase() === cfg.wrappedNative.toLowerCase())]
      : tokens,
    poolTokens: tokens,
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
    client: bgClient,
    protocols,
    pools: universe.pools,
    logger: clog,
    windowWords: env.TICK_WINDOW_WORDS,
    reconcileMs: env.RECONCILE_MS,
    reconcileFullMs: env.RECONCILE_FULL_MS,
    makeFeeds: (handlers) => {
      const feeds: Feed[] = watcherWsUrls.map(
        (url, i) => new WsFeed({ url, label: `ws${i}`, handlers, logger: clog, staleMs: Math.max(cfg.maxHeadAgeMs, 3_000) }),
      );
      if (feeds.length === 0) {
        feeds.push(
          new PollFeed({
            client: bgClient,
            label: 'http-poll',
            handlers,
            logger: clog,
            intervalMs: env.POLL_MS || cfg.blockTimeMs,
            quietIntervalMs: env.QUIET_POLL_MS,
          }),
        );
      }
      return feeds;
    },
  });

  // Track flash liquidity for ALL allowlisted tokens (single Multicall3) so non-hub 2-hop gaps
  // (e.g. WBTC/cbBTC, WBTC/EVA, wstETH/weETH, DAI/USDC.e) can borrow and execute too.
  const flash = new FlashBook(bgClient, waterfall, tokens.map((t) => t.address), cfg.wrappedNative, clog, env.AAVE_FLASH_FALLBACK);
  await flash.refresh();
  const l1FeeCache = new OpL1FeeCache(bgClient, cfg.l1Fee);
  await l1FeeCache.refresh().catch(() => undefined);

  let submitter: Submitter;
  let mode: 'watch-only' | 'dry-run' | 'live';
  let broadcaster: TxBroadcaster | undefined;
  let walletWei: bigint | undefined; // gas wallet balance, refreshed every minute (fast feed path)
  let revm: RevmSidecarSimulator | undefined;
  let breaker: CircuitBreaker | undefined;
  let race: RaceMeter | undefined;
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
      // Profit is paid to owner(). Until the owner wallet accepts the hand-over from the deployer,
      // owner() is still the deploy wallet: trading then would send profit to the wrong place.
      const read = (functionName: 'owner' | 'pendingOwner') => client.readContract({ address: rt.executor!, abi: OWNERSHIP_ABI, functionName });
      const [owner, pending, isOp] = await Promise.all([
        read('owner'),
        read('pendingOwner'),
        client.readContract({ address: rt.executor, abi: OWNERSHIP_ABI, functionName: 'isOperator', args: [rt.executionWallet] }),
      ]);
      if (pending !== zeroAddress) {
        throw new Error(`${key}: ownership hand-over not finished. The owner wallet ${pending} must accept it (acceptOwnership) before live trading; profit would go to ${owner} until then`);
      }
      if (!isOp) throw new Error(`${key}: execution wallet ${rt.executionWallet} is not an operator of the executor`);
      clog.info({ owner }, 'executor owner (all profit goes here)');
    }
    breaker = new CircuitBreaker({
      revertRateThreshold: env.CB_REVERT_RATE_THRESHOLD,
      revertWindow: env.CB_REVERT_WINDOW,
      dailyGasCapUsd: env.CB_DAILY_GAS_CAP_USD,
      dailyDrawdownCapUsd: env.CB_DAILY_DRAWDOWN_CAP_USD,
      sanityMaxProfitBps: env.SANITY_MAX_PROFIT_BPS,
      faultCooldownMin: env.CB_FAULT_COOLDOWN_MIN,
      maxConsecutiveLosses: env.CB_MAX_CONSECUTIVE_LOSSES,
      lossStreakCooldownMin: env.CB_LOSS_STREAK_COOLDOWN_MIN,
      maxSingleTradeLossUsd: env.CB_MAX_SINGLE_TRADE_LOSS_USD,
      stateFile: env.CB_STATE_DIR ? `${env.CB_STATE_DIR}/breaker-${key}.json` : undefined,
    });
    // revm sidecar (optional) answers simulations locally; eth_call is always the fallback. Never on
    // Arbitrum: its L1 data cost is folded into gas, which a local EVM can't see.
    let simulator: Simulator = new EthCallSimulator(client);
    if (env.SIM_BACKEND === 'revm') {
      if (cfg.l1Fee.kind === 'arbitrum') clog.warn('SIM_BACKEND=revm is not used on Arbitrum (L1 cost is in gas); using eth_call');
      else {
        revm = new RevmSidecarSimulator({ socketPath: env.REVM_SIDECAR_SOCKET, fallback: simulator, logger: clog, head: () => watcher.head?.number });
        simulator = revm;
      }
    }
    const nonces = signer ? new NonceManager(client, rt.executionWallet, env.MAX_IN_FLIGHT) : undefined;
    if (nonces) await nonces.warm().catch((e) => clog.warn({ err: (e as Error).message.split('\n')[0] }, 'initial nonce warm failed'));
    broadcaster = new TxBroadcaster({
      // Bid policy (TODO §4): the race meter tells whether a route's pools are contested.
      bidContext: (pools, grossUsd) => race?.bidContext(pools, grossUsd, env.TIP_CONTESTED_WINDOW_MIN * 60_000) ?? {},
      // Feed trading (TODO §6): routes priced after a pending feed tx are simulated after it.
      pendingFor: key === 'arbitrum' && env.ARBITRUM_FEED_TRADING ? (pools) => watcher.pendingFor(pools) : undefined,
      // Cached state read from memory instead of RPC on every trade (eliminates getBlock/getBalance/slot0/getL1Fee).
      cached: {
        baseFee: () => (watcher.head && watcher.headAgeMs() <= cfg.maxHeadAgeMs ? watcher.head.baseFeePerGas : undefined),
        blockNumber: () => watcher.head?.number,
        balance: () => walletWei,
        sqrt: (pool) => {
          const p = watcher.poolByAddress(pool as Address);
          return p && watcher.isFresh(p) && p.state?.type === 'cl' ? p.state.sqrtPriceX96 : undefined;
        },
        l1Fee: (data) => l1FeeCache.estimate(data),
      },
      chain: cfg,
      client,
      scanClient,
      rpcBudget,
      simulator,
      prices,
      breaker,
      executor: rt.executor,
      wallet: rt.executionWallet,
      cfg: broadcasterConfigFromEnv(env),
      logger: clog,
      signer,
      nonces,
      privateTxUrl: rt.privateTxUrl,
      publicTxUrls: mergeTxUrls(key, [rpc.primaryUrl, ...rpc.publicUrls]),
      killSwitch: makeKillSwitch(process.env, env.KILL_SWITCH_FILE),
    });
    submitter = broadcaster;
  }

  // Every try passes through the monitor: outcome counts, ledger, timing medians, daily totals.
  const ledgerDir = env.LEDGER_DIR ?? (env.CB_STATE_DIR ? `${env.CB_STATE_DIR}/ledger` : undefined);
  let walletEth: number | undefined;
  const stopExtra: (() => void)[] = [];
  if (revm) {
    const r = revm;
    stopExtra.push(() => r.close());
  }
  const seqTxUrl = SEQUENCER_TX_URLS[key];
  const warmTxUrls = mergeTxUrls(key, [seqTxUrl ?? '', ...rpc.publicUrls]).filter((u) => !isMeteredProviderUrl(u));
  if (!env.DRY_RUN && warmTxUrls.length > 0) {
    stopExtra.push(startSequencerWarmer(warmTxUrls, 10_000));
  }
  let engineRef: Engine | undefined;
  const monitor = new TradeMonitor({
    chain: key,
    inner: submitter,
    client: bgClient,
    executor: rt.executor,
    wallet: rt.executionWallet,
    ledger: ledgerDir ? new TradeLedger(ledgerDir, (e) => clog.warn({ err: e.message }, 'ledger write failed')) : undefined,
    logger: clog,
    headLagMs: () => watcher.headLagMs(),
    onWin: (pools, block) => engineRef?.notifyWin(pools, block),
    onDayEnd: (d) => {
      alerter.send(`daily:${key}:${d.day}`, 'info', formatDaily(key, mode, d, {
          walletEth,
          race: race?.summary(),
          potPct: env.RUNNING_COSTS_POT_PCT,
          // Weekly race board on Sundays (UTC), with the week's last daily summary.
          weekly: new Date(`${d.day}T00:00:00Z`).getUTCDay() === 0 ? race?.weeklySummary() : undefined,
        }), { force: true });
      race?.rollover();
    },
  });
  // A restart (every deploy) would zero /today: re-read today's sent trades from the ledger.
  const restored = await monitor.restoreFromLedger().catch(() => 0);
  if (restored) clog.info({ rows: restored }, "today's trades restored from the ledger");

  const engine = new Engine({
    chain: cfg,
    watcher,
    prices,
    tokens,
    flash,
    submitter: monitor,
    logger: clog,
    cfg: {
      minProfitUsd: env.MIN_PROFIT_USD,
      maxTradeUsd: env.MAX_TRADE_USD,
      crossDex: env.STRATEGY_CROSS_DEX,
      triangular: env.STRATEGY_TRIANGULAR,
      fourHop,
      maxCycles: env.MAX_CYCLES,
      deadlineSec: env.TX_DEADLINE_SEC,
      gasBase: env.ENGINE_GAS_BASE,
      gasPerHop: env.ENGINE_GAS_PER_HOP,
      sanityMaxProfitBps: env.SANITY_MAX_PROFIT_BPS,
      maxSubmitPerUpdate: env.MAX_IN_FLIGHT,
      chaseMaxPerWin: env.CHASE_MAX_PER_WIN,
      chaseCooldownMs: env.CHASE_COOLDOWN_MS,
    },
  });
  engineRef = engine;
  if (env.RACE_METER) {
    race = new RaceMeter({
      chain: key,
      client: bgClient,
      route: (l) => watcher.route(l),
      poolManager: protocols.uniswapV4?.poolManager,
      tokens,
      price: (t) => prices.get(t),
      nativeUsd: () => prices.get(cfg.wrappedNative),
      ourWallets: rt.executionWallet ? [rt.executionWallet] : [],
      minProfitUsd: env.MIN_PROFIT_USD,
      missedMinUsd: env.RACE_MISSED_MIN_USD,
      maxReceiptsPerMin: env.RACE_MAX_RECEIPTS_PER_MIN,
      dir: ledgerDir,
      logger: clog,
      sight: (ids, from, to) => engine.sight(ids, from, to),
      attempt: (pools, from, to) => monitor.attempt(pools, from, to),
    });
    const r = race;
    watcher.tap({ log: (pool, l) => r.onLog(pool, l), head: (h) => r.onHead(h) });
    // Chain-wide swap stream on its own socket (one subscription, pushed by the node, no polling).
    // Uses the secondary WS when multiple are configured, and can be turned off via RACE_SWAP_STREAM=false
    // on tight free-tier WebSocket quotas.
    if (env.RACE_SWAP_STREAM && secondaryWs) {
      r.attachSwapStream();
      const swaps = new WsFeed({
        url: secondaryWs,
        label: 'race-swaps',
        logger: clog,
        staleMs: 60_000,
        subscribeHeads: false,
        handlers: { onHead: () => undefined, onLog: (l) => r.onSwapLog(l), onConnected: () => undefined, onDisconnected: () => undefined },
      });
      swaps.setFilters([RaceMeter.swapFilter()]);
      swaps.start();
      stopExtra.push(() => swaps.stop());
    }
  }
  // Sequencer feed (TODO 15 Dec §6): measured always; traded on only with ARBITRUM_FEED_TRADING=true.
  if (key === 'arbitrum' && env.ARBITRUM_FEED_TRADING && !env.ARBITRUM_SEQUENCER_FEED_URL) clog.warn('ARBITRUM_FEED_TRADING is on but ARBITRUM_SEQUENCER_FEED_URL is empty; feed trading stays off');
  let seqFeed: SequencerFeedMeter | undefined;
  let feedSpec: FeedSpeculator | undefined;
  if (key === 'arbitrum' && env.ARBITRUM_SEQUENCER_FEED_URL) {
    const strip = (a: string) => a.toLowerCase().slice(2);
    const localDecoder = new LocalSwapDecoder(watcher.pools.values(), protocols, cfg.wrappedNative, (p) => watcher.isFresh(p));
    // Pre-build the tracked pool set once (including V4 PoolManager) instead of per feed frame.
    const feedPoolSet = new Set<string>();
    for (const p of watcher.pools.values()) {
      if (p.meta.kind !== 'uniV4') feedPoolSet.add(strip(p.meta.address));
    }
    if (protocols.uniswapV4?.poolManager) feedPoolSet.add(strip(protocols.uniswapV4.poolManager));
    if (env.ARBITRUM_FEED_TRADING) {
      const extraTargets = protocols.uniswapV4?.poolManager ? [protocols.uniswapV4.poolManager] : [];
      feedSpec = new FeedSpeculator({
        client: scanClient,
        watcher,
        localDecoder,
        localOnly: env.FEED_LOCAL_ONLY,
        maxInFlight: env.FEED_MAX_IN_FLIGHT,
        maxSimsPerMin: env.FEED_MAX_SIMS_PER_MIN,
        selectiveSim: env.FEED_SIM_SELECTIVE,
        simTargetSet: localDecoder.knownSimTargets(extraTargets),
        minSimEthWei: BigInt(Math.round(env.FEED_SIM_MIN_ETH * 1e9)) * 1_000_000_000n,
        minSimGas: BigInt(env.FEED_SIM_MIN_GAS),
        canSimulate: () => rpcBudget.canScanOnMain(),
        logger: clog.child({ part: 'feed-trading' }),
      });
    }
    const spec = feedSpec;
    const m = new SequencerFeedMeter({
      onFlagged: spec
        ? (t) => {
            watcher.wake();
            void spec.onFlagged(t);
          }
        : undefined,
      url: env.ARBITRUM_SEQUENCER_FEED_URL,
      logger: clog.child({ part: 'seq-feed' }),
      pools: () => feedPoolSet,
      tokens: new Set(tokens.map((t) => strip(t.address))),
      routers: localDecoder.knownRoutersNoPrefix(),
    });
    seqFeed = m;
    watcher.tap({ log: (pool, l) => m.onPoolLog(pool, l) });
    m.start();
    stopExtra.push(() => m.stop());
  }
  // Aave liquidations (on unless STRATEGY_LIQUIDATION=false). Free flash sources only: borrowing
  // from Aave to liquidate on Aave is avoided on purpose.
  let liq: LiquidationWorker | undefined;
  if (env.STRATEGY_LIQUIDATION && protocols.aaveV3) {
    const liqFlash = new FlashBook(bgClient, waterfall, tokens.map((t) => t.address), cfg.wrappedNative, clog, false);
    await liqFlash.refresh();
    const t = setInterval(() => void liqFlash.refresh(), env.FLASH_REFRESH_MS);
    t.unref?.();
    stopExtra.push(() => clearInterval(t));
    liq = new LiquidationWorker({
      chain: key,
      client: bgClient,
      logsClient: env.LIQ_LOGS_RPC_URL ? makePublicClient(key, [env.LIQ_LOGS_RPC_URL], 30_000) : undefined,
      aave: protocols.aaveV3,
      tokens,
      pools: () => watcher.pools.values(),
      isFresh: (p) => watcher.isFresh(p),
      flash: liqFlash,
      submitter: monitor,
      logger: clog.child({ worker: 'liquidation' }),
      head: () => watcher.head?.number,
      stateFile: env.CB_STATE_DIR ? `${env.CB_STATE_DIR}/aave-borrowers-${key}.json` : undefined,
      cfg: {
        minProfitUsd: env.MIN_PROFIT_USD,
        maxTradeUsd: env.MAX_TRADE_USD,
        hotHf: env.LIQ_HOT_HF,
        hotSweepMs: env.LIQ_HOT_SWEEP_MS,
        sweepMs: env.LIQ_SWEEP_MS,
        lookbackBlocks: BigInt(env.LIQ_LOOKBACK_BLOCKS),
        logSpan: BigInt(env.LIQ_LOG_SPAN),
        deadlineSec: env.TX_DEADLINE_SEC,
      },
    });
    const w = liq;
    stopExtra.push(() => w.stop());
  }
  // Morpho Blue liquidations: only with an executor that has Morpho support, and only when switched on.
  let morphoW: MorphoWorker | undefined;
  if (env.STRATEGY_MORPHO_LIQUIDATION && protocols.morphoBlue) {
    if (!gate.morpho && rt.executor) clog.warn('STRATEGY_MORPHO_LIQUIDATION is on but this executor has no Morpho support (redeploy needed); Morpho stays off');
    else {
      const w = new MorphoWorker({
        chain: key,
        client: bgClient,
        logsClient: env.LIQ_LOGS_RPC_URL ? makePublicClient(key, [env.LIQ_LOGS_RPC_URL], 30_000) : undefined,
        morpho: protocols.morphoBlue,
        tokens,
        prices,
        pools: () => watcher.pools.values(),
        isFresh: (p) => watcher.isFresh(p),
        submitter: monitor,
        logger: clog.child({ worker: 'morpho' }),
        head: () => watcher.head?.number,
        stateFile: env.CB_STATE_DIR ? `${env.CB_STATE_DIR}/morpho-borrowers-${key}.json` : undefined,
        cfg: {
          minProfitUsd: env.MIN_PROFIT_USD,
          maxTradeUsd: env.MAX_TRADE_USD,
          sweepMs: env.LIQ_SWEEP_MS,
          hotSweepMs: env.LIQ_HOT_SWEEP_MS,
          lookbackBlocks: BigInt(env.LIQ_LOOKBACK_BLOCKS),
          logSpan: BigInt(env.LIQ_LOG_SPAN),
          deadlineSec: env.TX_DEADLINE_SEC,
        },
      });
      morphoW = w;
      stopExtra.push(() => w.stop());
    }
  }
  engine.start();
  watcher.start();
  // A liquidation start failure (e.g. an Aave read) must not take arbitrage down with it.
  if (liq) {
    const w = liq;
    await w.start().catch((e) => clog.warn({ err: (e as Error).message.split('\n')[0] }, 'liquidation worker failed to start; arbitrage continues'));
    // Price updates pushed by the node (one chain-wide subscription): borrowers near the edge are
    // re-read the moment a feed moves, not up to LIQ_HOT_SWEEP_MS later.
    if (secondaryWs) {
      const prices = new WsFeed({
        url: secondaryWs,
        label: 'oracle-updates',
        logger: clog,
        staleMs: 60_000,
        subscribeHeads: false,
        handlers: {
          onHead: () => undefined,
          onLog: () => {
            watcher.wake();
            w.onPriceUpdate();
            morphoW?.onPriceUpdate();
          },
          onConnected: () => undefined,
          onDisconnected: () => undefined,
        },
      });
      prices.setFilters([LiquidationWorker.priceUpdateFilter()]);
      prices.start();
      stopExtra.push(() => prices.stop());
    }
  }

  if (morphoW) await morphoW.start().catch((e) => clog.warn({ err: (e as Error).message.split('\n')[0] }, 'morpho worker failed to start; arbitrage continues'));

  const timers: NodeJS.Timeout[] = [];
  const every = (ms: number, fn: () => unknown) => {
    const t = setInterval(() => void Promise.resolve(fn()).catch((e) => clog.warn({ err: (e as Error).message.split('\n')[0] }, 'periodic task failed')), ms);
    timers.push(t);
  };
  every(env.FLASH_REFRESH_MS, () => flash.refresh());
  if (cfg.l1Fee.kind === 'opStack') every(15_000, () => l1FeeCache.refresh());
  every(env.PRICE_REFRESH_MS, async () => {
    await refreshOraclePrices(bgClient, protocols.aaveV3?.oracle, tokens, prices);
    derivePoolPrices([...watcher.pools.values()], tokens, prices);
  });
  // Gas wallet balance (field notes §6/§7): status line + low-gas alert.
  if (rt.executionWallet) {
    const wallet = rt.executionWallet;
    const checkWallet = async () => {
      walletWei = await bgClient.getBalance({ address: wallet });
      walletEth = Number(walletWei) / 1e18;
      if (walletEth < env.LOW_GAS_BALANCE_ETH) {
        alerter.send(`lowgas:${key}`, 'warn', `${key} gas wallet low: ${walletEth.toFixed(4)} ETH (alert below ${env.LOW_GAS_BALANCE_ETH}). Top it up.`);
      } else alerter.clear(`lowgas:${key}`);
    };
    await checkWallet().catch(() => undefined);
    every(60_000, checkWallet);
  }

  let haltedFor: string | null = null;
  let stale = false;
  // 30 s status line (field notes §6/§7): alive? data fresh? finding anything? why tries end.
  every(env.STATUS_EVERY_MS, () => {
    monitor.rollover();
    const pools = [...watcher.pools.values()];
    const headAgeMs = Math.round(watcher.headAgeMs());
    // Alerts on state changes: breaker halt, stale data.
    const halt = breaker?.haltReason() ?? null;
    if (halt && halt !== haltedFor) alerter.send(`halt:${key}`, 'critical', `${key} trading halted by the circuit breaker: ${halt}`, { force: true });
    if (!halt && haltedFor) alerter.send(`halt:${key}`, 'info', `${key} circuit breaker cleared; trading resumed`, { force: true });
    haltedFor = halt;
    const nowStale = !Number.isFinite(headAgeMs) || headAgeMs > env.ALERT_STALE_MS;
    if (nowStale && !stale) alerter.send(`stale:${key}`, 'warn', `${key} market data is stale (no new block for ${Number.isFinite(headAgeMs) ? Math.round(headAgeMs / 1000) + ' s' : 'ever'}; feeds up: ${watcher.stats.feedsUp}). Not trading until it recovers.`);
    if (!nowStale && stale) {
      alerter.clear(`stale:${key}`);
      alerter.send(`fresh:${key}`, 'info', `${key} market data recovered`, { force: true });
    }
    stale = nowStale;
    clog.info(
      {
        mode,
        head: watcher.head?.number,
        headAgeMs,
        headLagMs: watcher.headLagMs(),
        feedsUp: watcher.stats.feedsUp,
        pools: pools.length,
        fresh: pools.filter((p) => watcher.isFresh(p)).length,
        walletEth: walletEth === undefined ? undefined : Math.round(walletEth * 1e5) / 1e5,
        halted: halt ?? undefined,
        ...monitor.statusFields(),
        ...(race?.statusFields() ?? {}),
        ...(liq?.statusFields() ?? {}),
        ...(seqFeed?.statusFields() ?? {}),
        ...(feedSpec?.statusFields() ?? {}),
        ...(morphoW?.statusFields() ?? {}),
        watcher: watcher.stats,
        engine: engine.stats,
      },
      'status',
    );
  });

  clog.info({ mode, pools: universe.pools.length, cycles: engine.index.cycles.length, feeds: rt.wsUrls.length || 'http-poll' }, 'chain started');
  const view: ChainView = {
    key,
    mode,
    today: () => {
      monitor.rollover();
      return monitor.today;
    },
    recent: () => monitor.recent,
    latched: () => breaker?.latched(),
    resetBreaker: () => {
      if (!breaker?.latched()) return;
      clog.warn({ was: breaker.latched() }, 'circuit breaker reset from Telegram /resume');
      breaker.reset();
    },
    status: () => {
      const pools = [...watcher.pools.values()];
      const age = watcher.headAgeMs();
      const halt = breaker?.haltReason();
      return [
        `Data: block ${watcher.head?.number ?? '?'}, ${Number.isFinite(age) ? (age / 1000).toFixed(1) + ' s old' : 'no block yet'}, ${pools.filter((p) => watcher.isFresh(p)).length}/${pools.length} pools fresh`,
        `Gas wallet: ${walletEth === undefined ? 'unknown' : walletEth.toFixed(4) + ' ETH'}`,
        liqLine(liq),
        ...(seqFeed ? [seqFeed.summaryLine()] : []),
        ...(feedSpec ? [feedSpec.summaryLine(broadcaster?.stats, env.FEED_FAST_SEND ? env.FEED_FAST_MAX_REVERT_USD_PER_DAY : undefined)] : []),
        halt ? `Circuit breaker: HALTED (${halt})` : 'Circuit breaker: ok',
        breakerCounts(breaker),
        rpcBudget.formatLogLine(),
      ].join('\n');
    },
  };
  return {
    key,
    mode,
    view,
    pools: universe.pools.length,
    healthy: () => Number.isFinite(watcher.headAgeMs()) && watcher.headAgeMs() < env.ALERT_STALE_MS,
    stop: () => {
      for (const t of timers) clearInterval(t);
      for (const f of stopExtra) f();
      watcher.stop();
    },
  };
}

function breakerCounts(b: CircuitBreaker | undefined): string {
  if (!b) return 'Lost races today: n/a (not live)';
  const s = b.snapshot();
  return `Today: ${s.lostRaces ?? 0} lost races, ${s.cancels ?? 0} cancels, ${s.faults ?? 0} faults (only faults count toward a halt)`;
}

function liqLine(liq: LiquidationWorker | undefined): string {
  if (!liq) return 'Liquidations: off';
  const l = liq.statusFields().liquidations as { borrowers?: number; withDebt?: number; hot?: number; minHf?: number };
  return `Aave: ${l.borrowers ?? 0} borrowers indexed, ${l.withDebt ?? 0} with debt, ${l.hot ?? 0} near liquidation${l.minHf !== undefined ? ` (lowest health ${l.minHf})` : ''}`;
}

async function main(): Promise<void> {
  const env = loadEngineEnv();
  const log = createLogger('engine', env.LOG_LEVEL);
  const alerter = new Alerter({
    telegramToken: env.TELEGRAM_BOT_TOKEN,
    telegramChatId: env.TELEGRAM_CHAT_ID,
    webhookUrl: env.ALERT_WEBHOOK_URL,
    cooldownMs: env.ALERT_COOLDOWN_MS,
    logger: log,
  });
  const fatal = (what: string, e: unknown) => {
    log.fatal({ err: redact((e as Error)?.message ?? String(e)) }, what);
    alerter.send('crash', 'critical', `engine crashed (${what}): ${((e as Error)?.message ?? String(e)).slice(0, 200)}. Railway will restart it.`, { force: true });
    setTimeout(() => process.exit(1), 1_500).unref();
  };
  process.on('uncaughtException', (e) => fatal('uncaught exception', e));
  process.on('unhandledRejection', (e) => fatal('unhandled rejection', e));

  const rpcBudget = new RpcBudgetTracker({
    monthlyLimitCu: env.RPC_MONTHLY_CU_LIMIT,
    utilization: env.RPC_BUDGET_UTILIZATION,
    failoverThreshold: env.RPC_FAILOVER_THRESHOLD,
    failoverCooldownMs: env.RPC_FAILOVER_COOLDOWN_MS,
    stateFile: env.CB_STATE_DIR ? `${env.CB_STATE_DIR}/rpc-budget.json` : undefined,
  });

  log.info({ chains: Object.keys(env.chains), dryRun: env.DRY_RUN, alerts: alerter.enabled, heartbeat: Boolean(env.HEARTBEAT_URL) }, 'arbitron engine starting');
  let running: Running[];
  try {
    running = await Promise.all((Object.keys(env.chains) as ChainKey[]).map((k) => startChain(k, env, log, alerter, rpcBudget)));
  } catch (e) {
    alerter.send('startfail', 'critical', `engine failed to start: ${(e as Error).message.slice(0, 200)}`, { force: true });
    await new Promise((r) => setTimeout(r, 1_500));
    throw e;
  }
  alerter.send('started', 'info', `started: ${running.map((r) => `${r.key} ${r.mode}, ${r.pools} pools`).join('; ')}`, { force: true });
  // Once-a-minute Railway log line showing daily & monthly CU budget + active price-scanning target.
  log.info(rpcBudget.formatLogLine());
  const budgetTimer = setInterval(() => {
    rpcBudget.flush();
    log.info(rpcBudget.formatLogLine());
  }, env.RPC_BUDGET_LOG_MS);
  budgetTimer.unref?.();

  let control: TelegramControl | undefined;
  if (env.TELEGRAM_CONTROL && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    control = new TelegramControl({
      token: env.TELEGRAM_BOT_TOKEN,
      chatId: env.TELEGRAM_CHAT_ID,
      chains: running.map((r) => r.view),
      killFile: env.KILL_SWITCH_FILE,
      liveEnvOff: !env.LIVE,
      allowResume: env.TELEGRAM_ALLOW_RESUME,
      logger: log.child({ part: 'telegram-control' }),
    });
    control.start();
    if (control.paused()) alerter.send('paused', 'warn', 'live sending is PAUSED (from Telegram earlier). /resume to allow trades.', { force: true });
  }
  const stopHeartbeat = env.HEARTBEAT_URL ? startHeartbeat(env.HEARTBEAT_URL, env.HEARTBEAT_MS, () => running.every((r) => r.healthy()), log) : () => undefined;

  const shutdown = (sig: string) => {
    log.info({ sig }, 'shutting down');
    alerter.send('stopped', 'warn', `stopping (${sig}): redeploy or manual stop`, { force: true });
    clearInterval(budgetTimer);
    rpcBudget.flush();
    stopHeartbeat();
    control?.stop();
    for (const r of running) r.stop();
    // Give in-flight sends a moment to log their outcome; nonces are re-read from chain on start.
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  console.error('engine failed to start:', scrubUrls((e as Error).message));
  process.exit(1);
});
