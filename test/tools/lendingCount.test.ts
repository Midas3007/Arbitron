import { describe, expect, it } from 'vitest';
import { encodeAbiParameters, encodeEventTopics, type Address, type Hex } from 'viem';
import { classifyLog, formatRows, LENDING_EVENTS, LENDING_TOPICS, summarize } from '../../src/tools/lendingCount.js';

const POOL = '0x794a61358D6845594F94dc1DB02A252b5b4814aD' as Address;
const A = '0x1111111111111111111111111111111111111111' as Address;
const B = '0x2222222222222222222222222222222222222222' as Address;

function aaveLog(address: Address, liquidator: Address) {
  const topics = encodeEventTopics({ abi: LENDING_EVENTS, eventName: 'LiquidationCall', args: { collateralAsset: A, debtAsset: B, user: A } } as never) as Hex[];
  const data = encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }, { type: 'address' }, { type: 'bool' }], [10n, 11n, liquidator, false]);
  return { address, topics, data, blockNumber: 1n };
}

describe('lendingCount', () => {
  it('has one distinct topic per event shape', () => {
    expect(new Set(LENDING_TOPICS).size).toBe(LENDING_TOPICS.length);
    expect(LENDING_TOPICS.length).toBe(11);
  });

  it('splits Aave by the known pool and reads the liquidator', () => {
    const r = classifyLog(aaveLog(POOL, A), { aavePool: POOL });
    expect(r?.venue).toBe('Aave V3');
    expect(r?.liquidator).toBe(A);
    expect(classifyLog(aaveLog(B, A), { aavePool: POOL })?.venue).toBe('Aave V3 forks');
  });

  it('decodes Compound v2 LiquidateBorrow (no indexed fields)', () => {
    const ev = LENDING_EVENTS.find((e) => e.name === 'LiquidateBorrow')!;
    const topics = encodeEventTopics({ abi: [ev], eventName: 'LiquidateBorrow' } as never) as Hex[];
    const data = encodeAbiParameters(ev.inputs as never, [B, A, 5n, A, 6n] as never);
    const r = classifyLog({ address: A, topics, data, blockNumber: 2n });
    expect(r?.venue).toBe('Compound v2 forks');
    expect(r?.liquidator).toBe(B);
  });

  it('ignores unknown topics', () => {
    expect(classifyLog({ address: A, topics: [`0x${'ab'.repeat(32)}`], data: '0x', blockNumber: 1n })).toBeNull();
  });

  it('summarizes counts, liquidators and top-3 share', () => {
    const recs = [A, A, B, A].map((l) => classifyLog(aaveLog(POOL, l), { aavePool: POOL })!);
    const [row] = summarize(recs, 2, () => 1.5);
    expect(row).toMatchObject({ venue: 'Aave V3', count: 4, perDay: 2, emitters: 1, liquidators: 2, top3Share: 1, usd: 6 });
    expect(formatRows([row!])[1]).toContain('$6');
  });
});
