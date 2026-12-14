import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PublicClient } from 'viem';
import type { Assessment, ExecutionOutcome, ExecutionRequest } from '../../src/core/txBroadcaster.js';
import { Alerter, redact } from '../../src/monitoring/alerts.js';
import { LEDGER_COLUMNS, TradeLedger, toCsvLine } from '../../src/monitoring/ledger.js';
import { classifyEnd, classifyRevert } from '../../src/monitoring/reasons.js';
import { Rolling } from '../../src/monitoring/rolling.js';
import { formatDaily } from '../../src/monitoring/summary.js';
import { TradeMonitor } from '../../src/monitoring/tradeMonitor.js';
import { nullLogger } from '../../src/utils/logger.js';

const req: ExecutionRequest = {
  id: 'base:1:abc',
  strategyId: 1,
  plan: { flashSource: 1, flashNative: false, flashToken: '0x4200000000000000000000000000000000000006', flashAmount: 10n, minProfit: 1n, deadline: 0n, hops: [{ venue: 3, venueKey: '0x0000000000000000000000000000000000000001', pool: '0x0000000000000000000000000000000000000002', tokenIn: '0x4200000000000000000000000000000000000006', tokenOut: '0x4200000000000000000000000000000000000006', minOut: 0n, data: '0x' }], extra: '0x', checks: [] },
  route: 'WETH-[uniV3]->USDC',
  amountUsd: 1000,
};

const assessment = (): Assessment =>
  ({
    simProfit: 10n,
    gasUsed: 300_000n,
    baseFee: 1_000_000n,
    l1FeeWei: 0n,
    bid: { maxPriorityFeePerGas: 2_000_000_000n, maxFeePerGas: 3_000_000_000n, expectedCostWei: 0n },
    netUsd: 4.5,
    profitUsd: 5,
    minProfit: 1n,
    tokenUsd: 3000,
    nativeUsd: 3000,
    plan: req.plan,
    data: '0x',
    routeKey: '1:3',
    checked: true,
    timing: { dataAgeMs: 20, pickToSubmitMs: 5, assessMs: 40, signMs: 1, sendToLandedMs: 900, pickToLandedMs: 950, blockAtSend: 100n, blockLanded: 101n },
  }) as unknown as Assessment;

const fakeClient = {
  getTransactionReceipt: async () => ({ blockNumber: 101n, gasUsed: 300_000n, effectiveGasPrice: 3_000_000n, l1Fee: 1_000_000_000_000n }),
  getBlock: async () => ({ baseFeePerGas: 1_000_000n }),
  call: async () => {
    throw Object.assign(new Error('reverted'), { data: '0x12345678' });
  },
} as unknown as PublicClient;

function monitorWith(outcomes: ExecutionOutcome[], clock = () => Date.parse('2026-12-10T12:00:00Z')) {
  let i = 0;
  const dir = mkdtempSync(join(tmpdir(), 'arbitron-ledger-'));
  const ledger = new TradeLedger(dir);
  const days: string[] = [];
  const m = new TradeMonitor({
    chain: 'base',
    inner: { submit: async () => outcomes[i++]! },
    client: fakeClient,
    executor: '0x00000000000000000000000000000000000000e1',
    wallet: '0x00000000000000000000000000000000000000e2',
    ledger,
    logger: nullLogger,
    headLagMs: () => 300,
    onDayEnd: (d) => days.push(d.day),
    clock,
  });
  return { m, ledger, dir, days };
}

describe('reasons', () => {
  it('buckets broadcaster skip reasons', () => {
    expect(classifyEnd('simulation reverted: GapGone')).toBe('gap-gone');
    expect(classifyEnd('net $0.10 < MIN_PROFIT_USD $2')).toBe('below-min');
    expect(classifyEnd('2 tx(s) already in flight')).toBe('busy');
    expect(classifyEnd('route shares a pool with a trade in flight')).toBe('busy');
    expect(classifyEnd('kill switch: LIVE=0')).toBe('halted');
    expect(classifyEnd('circuit breaker: daily gas')).toBe('halted');
    expect(classifyEnd('simulated edge 2000 bps > sanity ceiling 1000 bps')).toBe('implausible');
    expect(classifyEnd('base fee 9 above MAX_FEE cap')).toBe('gas-cap');
    expect(classifyEnd('something new')).toBe('other');
  });
  it('splits reverts by gas burnt', () => {
    expect(classifyRevert(41_000n, false)).toBe('beaten-at-check');
    expect(classifyRevert(480_000n, false)).toBe('reverted-after-swap');
    expect(classifyRevert(21_000n, true)).toBe('cancelled');
  });
});

describe('Rolling', () => {
  it('keeps a window and a median', () => {
    const r = new Rolling(3);
    expect(r.median()).toBeUndefined();
    [5, 1, 3, 100].forEach((x) => r.push(x));
    expect(r.count).toBe(3);
    expect(r.median()).toBe(3);
    r.push(undefined);
    r.push(Number.NaN);
    expect(r.count).toBe(3);
  });
});

describe('ledger', () => {
  it('writes a header once and escapes cells', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'arbitron-ledger-'));
    const l = new TradeLedger(dir);
    const at = new Date('2026-12-10T01:00:00Z');
    await l.record({ id: 'a', route: 'x,"y"', netUsd: 1.23456 }, at);
    await l.record({ id: 'b' }, at);
    const lines = readFileSync(l.fileFor(at), 'utf8').trim().split('\n');
    expect(lines[0]).toBe(LEDGER_COLUMNS.join(','));
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('"x,""y"""');
    expect(lines[1]).toContain('1.2346');
    expect(toCsvLine({}).split(',')).toHaveLength(LEDGER_COLUMNS.length);
  });
});

describe('TradeMonitor', () => {
  it('counts skips by reason and passes outcomes through unchanged', async () => {
    const out: ExecutionOutcome = { status: 'skipped', reason: 'simulation reverted: x' };
    const { m } = monitorWith([out]);
    expect(await m.submit(req)).toBe(out);
    expect(m.today.ended['gap-gone']).toBe(1);
    expect(m.lastEnd?.reason).toBe('gap-gone');
  });

  it('ledgers a win with gas split into base, tip and L1 fee', async () => {
    const out: ExecutionOutcome = { status: 'included', hash: `0x${'1'.repeat(64)}`, reverted: false, cancelled: false, bumps: 0, gasUsed: 300_000n, costWei: 300_000n * 3_000_000n + 10n ** 12n, realizedProfit: 10n, netUsd: 4, assessment: assessment() };
    const { m, ledger } = monitorWith([out]);
    await m.submit(req);
    expect(m.today).toMatchObject({ sent: 1, wins: 1 });
    expect(m.today.netUsd).toBe(4);
    const [header, row] = readFileSync(ledger.fileFor(new Date('2026-12-10T12:00:00Z')), 'utf8').trim().split('\n');
    const rec = Object.fromEntries(header!.split(',').map((k, i) => [k, row!.split(',')[i]]));
    expect(rec.status).toBe('included');
    expect(rec.route).toBe('WETH-[uniV3]->USDC');
    // base 300k * 1e6 wei = 3e11 wei = $0.0009; tip 300k * 2e6 = 6e11 = $0.0018; l1 1e12 = $0.003
    expect(Number(rec.baseGasUsd)).toBeCloseTo(0.0009, 4);
    expect(Number(rec.tipUsd)).toBeCloseTo(0.0018, 4);
    expect(Number(rec.l1FeeUsd)).toBeCloseTo(0.003, 4);
    expect(rec.headLagMs).toBe('300');
    expect(m.statusFields()).toMatchObject({ timingMedianMs: { sendToLanded: 900, blocksToLand: 1 } });
  });

  it('classifies a lost race and replays it for the named error', async () => {
    const out: ExecutionOutcome = { status: 'included', hash: `0x${'2'.repeat(64)}`, reverted: true, cancelled: false, bumps: 0, gasUsed: 40_000n, costWei: 10n ** 12n, realizedProfit: 0n, netUsd: -0.01, assessment: assessment() };
    const { m, ledger } = monitorWith([out]);
    await m.submit(req);
    expect(m.today.reverts['beaten-at-check']).toBe(1);
    const text = readFileSync(ledger.fileFor(new Date('2026-12-10T12:00:00Z')), 'utf8');
    expect(text).toContain('beaten-at-check');
    expect(text).toContain('replay: 0x12345678');
  });

  it('rolls the day over at UTC midnight and reports the finished day', async () => {
    let now = Date.parse('2026-12-10T23:59:59Z');
    const { m, days } = monitorWith([{ status: 'skipped', reason: 'x' }, { status: 'skipped', reason: 'x' }], () => now);
    await m.submit(req);
    now = Date.parse('2026-12-11T00:00:01Z');
    await m.submit(req);
    expect(days).toEqual(['2026-12-10']);
    expect(m.today).toMatchObject({ day: '2026-12-11', tries: 1 });
  });
});

describe('alerts', () => {
  it('rate-limits per key, redacts URLs, and never logs the bot token', async () => {
    const posts: { url: string; body: string }[] = [];
    const logs: string[] = [];
    const logger = { ...nullLogger, info: (...a: unknown[]) => logs.push(JSON.stringify(a)), warn: (...a: unknown[]) => logs.push(JSON.stringify(a)), error: (...a: unknown[]) => logs.push(JSON.stringify(a)) } as unknown as typeof nullLogger;
    let now = 0;
    const a = new Alerter({
      telegramToken: 'SECRET-TOKEN',
      telegramChatId: '42',
      logger,
      cooldownMs: 1_000,
      clock: () => now,
      fetch: (async (url: string, init: { body: string }) => {
        posts.push({ url, body: init.body });
        throw new Error(`connect failed ${url}`);
      }) as unknown as typeof fetch,
    });
    expect(a.send('k', 'warn', 'rpc https://base.example/v2/KEY failed')).toBe(true);
    expect(a.send('k', 'warn', 'again')).toBe(false);
    now = 2_000;
    expect(a.send('k', 'warn', 'later')).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toContain('<url>');
    expect(posts[0]!.body).not.toContain('KEY');
    expect(logs.join('\n')).not.toContain('SECRET-TOKEN');
    expect(a.failed).toBe(2);
  });

  it('redact strips URLs and 32-byte hex', () => {
    expect(redact(`wss://x.io/k?a=1 and 0x${'ab'.repeat(32)}`)).toBe('<url> and <hex64>');
  });
});

describe('daily summary', () => {
  it('reads as plain sentences', () => {
    const text = formatDaily('base', 'live', {
      day: '2026-12-10',
      tries: 100,
      ended: { 'gap-gone': 60, 'below-min': 30 },
      sent: 10,
      wins: 4,
      reverts: { 'beaten-at-check': 5, 'reverted-after-swap': 1, cancelled: 0 },
      stuck: 0,
      sendFailed: 0,
      grossUsd: 30,
      costUsd: 6,
      tipUsd: 4,
      netUsd: 24,
      dryRuns: 0,
      dryRunNetUsd: 0,
      dryOpps: 0,
      dryOppNetUsd: 0,
      dryByRoute: {},
      bestWinUsd: 12,
      byRoute: { 'triangular:3-3-3': { wins: 3, netUsd: 20 } },
    }, { walletEth: 0.05, potPct: 10, weekly: 'Race board, week from 2026-12-07' });
    expect(text).toContain('Running-costs pot: $2.40');
    expect(text).toContain('Race board, week from');
    expect(text).toContain('4 won of 10 sent. Net $24.00');
    expect(text).toContain('5 stopped cheaply at the price check');
    expect(text).toContain('gap-gone 60');
    expect(text).toContain('Gas wallet: 0.0500 ETH');
    expect(text).not.toContain('Would execute');
  });

  it('counts a gap that repeats every block once, at its best, and lists it', async () => {
    let now = Date.parse('2026-12-10T12:00:00Z');
    const dry = (net: number): ExecutionOutcome => ({ status: 'dry-run', assessment: { ...assessment(), netUsd: net } }) as ExecutionOutcome;
    // Same route: 3 blocks in a row (one opportunity, best $6), then again 2 min later (a second one).
    const { m } = monitorWith([dry(4), dry(6), dry(5), dry(3)], () => now);
    await m.submit(req);
    now += 2_000;
    await m.submit(req);
    now += 2_000;
    await m.submit(req);
    now += 120_000;
    await m.submit(req);
    const d = m.today;
    expect(d.dryRuns).toBe(4);
    expect(d.dryRunNetUsd).toBe(18);
    expect(d.dryOpps).toBe(2);
    expect(d.dryOppNetUsd).toBe(9);
    expect(d.dryByRoute['WETH-[uniV3]->USDC']).toMatchObject({ opps: 2, netUsd: 9, bestUsd: 6, bestSizeUsd: 1000 });
    expect(m.recent).toHaveLength(4);
    const text = formatDaily('base', 'dry-run', d);
    expect(text).toContain('2 separate opportunities, simulated net $9.00');
    expect(text).toContain('(4 "would execute" lines in total');
    expect(text).toContain('Best single: $6.00 on a $1,000 trade at 12:00 UTC, WETH-[uniV3]->USDC.');
    expect(text).toContain('• WETH-[uniV3]->USDC: 2× $9.00 (best $6.00)');
  });

  it('says so when dry-run found nothing', () => {
    const { m } = monitorWith([]);
    expect(formatDaily('base', 'dry-run', m.today)).toContain('Would execute: none found');
  });
});

describe('TradeMonitor.restoreFromLedger', () => {
  it("re-reads today's sent trades for its own chain after a restart", async () => {
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { TradeLedger, parseLedgerCsv, toCsvLine } = await import('../../src/monitoring/ledger.js');
    const dir = await mkdtemp(join(tmpdir(), 'ledger-'));
    const now = Date.parse('2026-12-14T20:00:00Z');
    const ledger = new TradeLedger(dir);
    await ledger.record({ chain: 'arbitrum', status: 'included', route: 'WETH-[pancakeV3]->WBTC, back', tx: '0xaa', grossUsd: 0, netUsd: -0.004, revert: 'beaten-at-check', amountUsd: 78 }, new Date(now - 3_600_000));
    await ledger.record({ chain: 'arbitrum', status: 'included', route: 'r2', tx: '0xbb', grossUsd: 1.5, netUsd: 1.2, tipUsd: 0.1 }, new Date(now - 1_800_000));
    await ledger.record({ chain: 'base', status: 'included', route: 'r3', tx: '0xcc', grossUsd: 0, netUsd: -0.03, revert: 'reverted-after-swap' }, new Date(now - 900_000));
    expect(parseLedgerCsv('a,b\n"x,""y""",2\n')).toEqual([{ a: 'x,"y"', b: '2' }]);
    const m = new TradeMonitor({ chain: 'arbitrum', inner: { submit: async () => ({ status: 'skipped', reason: 'x' }) }, client: {} as never, ledger, logger: nullLogger, clock: () => now });
    expect(await m.restoreFromLedger()).toBe(2);
    expect(m.today).toMatchObject({ sent: 2, wins: 1, bestWinUsd: 1.2, reverts: { 'beaten-at-check': 1 } });
    expect(m.today.netUsd).toBeCloseTo(1.196, 6);
    expect(m.today.costUsd).toBeCloseTo(0.304, 6);
    void toCsvLine;
  });
});
