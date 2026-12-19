import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, type Address, type Hex } from 'viem';
import {
  aggregateRivalLeaderboard,
  DEFAULT_DEPLOYMENTS,
  detectAtomicArbsFromLogs,
  getLogsChunked,
  publicDashboardRpcUrls,
  RangeLimitError,
  resolveDeploymentDefaults,
  type RawRpcLog,
  type RivalArbFill,
} from '../../src/core/onchainHistory.js';
import { SWAP_TOPIC } from '../../src/monitoring/raceMeter.js';

function encodeV3SwapData(amount0: bigint, amount1: bigint): Hex {
  return encodeAbiParameters(
    [
      { type: 'int256' },
      { type: 'int256' },
      { type: 'uint160' },
      { type: 'uint128' },
      { type: 'int24' },
    ],
    [amount0, amount1, 1n, 1n, 0],
  );
}

describe('onchainHistory', () => {
  it('resolves Arbitron deployment defaults and chooses optimal public RPC ordering per chain', () => {
    const arb = resolveDeploymentDefaults('arbitrum');
    expect(arb.currentExecutor).toBe(DEFAULT_DEPLOYMENTS.arbitrum.currentExecutor);
    expect(arb.executionWallet).toBe(DEFAULT_DEPLOYMENTS.arbitrum.executionWallet);
    expect(arb.ownerWallet).toBe(DEFAULT_DEPLOYMENTS.arbitrum.ownerWallet);
    expect(arb.previousExecutors.length).toBeGreaterThanOrEqual(2);

    const arbUrls = publicDashboardRpcUrls('arbitrum', 'swap-logs');
    expect(arbUrls[0]).toContain('arb1.arbitrum.io');
    expect(publicDashboardRpcUrls('base', 'contract-logs')[0]).toContain('publicnode.com');
    expect(publicDashboardRpcUrls('base', 'swap-logs')[0]).toContain('base.drpc.org');
  });

  it('halves chunk size automatically when RPC rejects a wide block range', async () => {
    const calls: Array<[bigint, bigint]> = [];
    const { logs, truncated } = await getLogsChunked({
      fromBlock: 100n,
      toBlock: 199n,
      initialChunkSize: 100n,
      minChunkSize: 25n,
      maxRequests: 20,
      filter: {},
      fetchLogs: async (from, to) => {
        calls.push([from, to]);
        if (to - from + 1n > 50n) {
          throw new RangeLimitError('query returned more than 10000 results');
        }
        return [
          {
            address: '0x0000000000000000000000000000000000000001',
            topics: [SWAP_TOPIC.V3 as Hex],
            data: '0x',
            blockNumber: `0x${to.toString(16)}` as Hex,
            transactionHash: `0x${to.toString(16).padStart(64, '0')}` as Hex,
            logIndex: '0x0',
          },
        ];
      },
    });

    expect(truncated).toBe(false);
    expect(calls[0]).toEqual([100n, 199n]); // initial 100-block attempt failed
    expect(calls[1]).toEqual([150n, 199n]); // halved to 50 blocks
    expect(calls[2]).toEqual([100n, 149n]); // remaining 50 blocks
    expect(logs).toHaveLength(2);
  });

  it('detects atomic multi-pool arbitrages and ignores directional swaps', () => {
    const WETH = '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1' as Address;
    const USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' as Address;
    const POOL_A = '0x1111111111111111111111111111111111111111' as Address;
    const POOL_B = '0x2222222222222222222222222222222222222222' as Address;
    const ARB_TX = ('0x' + 'aa'.repeat(32)) as Hex;
    const USER_TX = ('0x' + 'bb'.repeat(32)) as Hex;

    const logs: RawRpcLog[] = [
      // Atomic arb: buys 1 WETH for 3000 USDC on Pool A, sells 1 WETH for 3015 USDC on Pool B -> +$15 USDC net
      {
        address: POOL_A,
        topics: [SWAP_TOPIC.V3 as Hex],
        data: encodeV3SwapData(-1_000_000_000_000_000_000n, 3_000_000_000n),
        blockNumber: '0x64',
        transactionHash: ARB_TX,
        logIndex: '0x0',
      },
      {
        address: POOL_B,
        topics: [SWAP_TOPIC.V3 as Hex],
        data: encodeV3SwapData(1_000_000_000_000_000_000n, -3_015_000_000n),
        blockNumber: '0x64',
        transactionHash: ARB_TX,
        logIndex: '0x1',
      },
      // Normal directional user swap: spends 3000 USDC to get 1 WETH on Pool A (1 pool, not an arb)
      {
        address: POOL_A,
        topics: [SWAP_TOPIC.V3 as Hex],
        data: encodeV3SwapData(-1_000_000_000_000_000_000n, 3_000_000_000n),
        blockNumber: '0x65',
        transactionHash: USER_TX,
        logIndex: '0x0',
      },
    ];

    const poolTokens = new Map<string, [Address, Address]>([
      [POOL_A.toLowerCase(), [WETH, USDC]],
      [POOL_B.toLowerCase(), [WETH, USDC]],
    ]);
    const tokenDecimals = new Map<string, number>([
      [WETH.toLowerCase(), 18],
      [USDC.toLowerCase(), 6],
    ]);
    const tokenSymbols = new Map<string, string>([
      [WETH.toLowerCase(), 'WETH'],
      [USDC.toLowerCase(), 'USDC'],
    ]);
    const pricesUsd = new Map<string, number>([
      [WETH.toLowerCase(), 3_000],
      [USDC.toLowerCase(), 1],
    ]);

    const res = detectAtomicArbsFromLogs({
      logs,
      poolTokens,
      tokenDecimals,
      tokenSymbols,
      pricesUsd,
    });

    expect(res.multiPoolTxs).toBe(1);
    expect(res.arbs).toHaveLength(1);
    expect(res.arbs[0]!.txHash).toBe(ARB_TX);
    expect(res.arbs[0]!.grossUsd).toBeCloseTo(15, 2);
    expect(res.arbs[0]!.gainedTokens).toEqual(['USDC']);
  });

  it('aggregates Me vs Rivals head-to-head stats and leaderboard accurately', () => {
    const ME = DEFAULT_DEPLOYMENTS.arbitrum.executionWallet;
    const RIVAL_1 = '0x1000000000000000000000000000000000000001' as Address;
    const RIVAL_2 = '0x2000000000000000000000000000000000000002' as Address;

    const fills: RivalArbFill[] = [
      {
        blockNumber: '101',
        timestamp: '2026-12-19T08:00:00.000Z',
        txHash: ('0x' + '01'.repeat(32)) as Hex,
        operator: RIVAL_1,
        contract: '0x9000000000000000000000000000000000000001',
        ours: false,
        actorLabel: '0x1000…0001',
        grossUsd: 20,
        gasUsd: 2,
        netUsd: 18,
        gasGwei: 0.05,
        gasUsed: '200000',
        poolsCount: 2,
        gainedTokens: ['USDC'],
        explorerUrl: 'https://arbiscan.io/tx/0x01',
      },
      {
        blockNumber: '102',
        timestamp: '2026-12-19T08:01:00.000Z',
        txHash: ('0x' + '02'.repeat(32)) as Hex,
        operator: RIVAL_1,
        contract: '0x9000000000000000000000000000000000000002',
        ours: false,
        actorLabel: '0x1000…0001',
        grossUsd: 10,
        gasUsd: 1,
        netUsd: 9,
        gasGwei: 0.07,
        gasUsed: '210000',
        poolsCount: 3,
        gainedTokens: ['WETH'],
        explorerUrl: 'https://arbiscan.io/tx/0x02',
      },
      {
        blockNumber: '103',
        timestamp: '2026-12-19T08:02:00.000Z',
        txHash: ('0x' + '03'.repeat(32)) as Hex,
        operator: ME,
        contract: DEFAULT_DEPLOYMENTS.arbitrum.currentExecutor,
        ours: true,
        actorLabel: 'You (Arbitron)',
        grossUsd: 12,
        gasUsd: 0.6,
        netUsd: 11.4,
        gasGwei: 0.02,
        gasUsed: '180000',
        poolsCount: 2,
        gainedTokens: ['USDC'],
        explorerUrl: 'https://arbiscan.io/tx/0x03',
      },
      {
        blockNumber: '104',
        timestamp: '2026-12-19T08:03:00.000Z',
        txHash: ('0x' + '04'.repeat(32)) as Hex,
        operator: RIVAL_2,
        contract: '0x9000000000000000000000000000000000000003',
        ours: false,
        actorLabel: '0x2000…0002',
        grossUsd: 5,
        gasUsd: 0.5,
        netUsd: 4.5,
        gasGwei: 0.03,
        gasUsed: '190000',
        poolsCount: 2,
        gainedTokens: ['USDT0'],
        explorerUrl: 'https://arbiscan.io/tx/0x04',
      },
    ];

    const { summary, leaderboard } = aggregateRivalLeaderboard(fills, 'https://arbiscan.io');
    expect(summary.totalArbFills).toBe(4);
    expect(summary.ourFills).toBe(1);
    expect(summary.rivalFills).toBe(3);
    expect(summary.ourSharePct).toBeCloseTo(25, 2);
    expect(summary.topRivalSharePct).toBeCloseTo(50, 2);
    expect(summary.uniqueOperators).toBe(3);
    expect(summary.totalGrossUsd).toBeCloseTo(47, 2);

    expect(leaderboard[0]!.operator).toBe(RIVAL_1);
    expect(leaderboard[0]!.contracts).toHaveLength(2);
    expect(leaderboard[0]!.costPctOfGross).toBeCloseTo(10, 2);
    expect(leaderboard[1]!.ours).toBe(true);
    expect(leaderboard[1]!.label).toBe('You (Arbitron)');
  });
});
