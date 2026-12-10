import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { toFunctionSelector } from 'viem';
import { describe, expect, it } from 'vitest';
import { ABI_FILE, ARTIFACT, renderAbi } from '../../scripts/gen-abi.js';
import {
  FLASH_SOURCE,
  STRATEGY,
  VENUE,
  decodeExecute,
  decodeLiquidation,
  decodeV4HopData,
  encodeExecute,
  encodeLiquidation,
  hopData,
  type Plan,
} from '../../src/core/planCodec.js';

const sol = readFileSync(join(__dirname, '..', '..', 'contracts', 'src', 'libraries', 'ExecutorTypes.sol'), 'utf8');

function solConstants(lib: string): Record<string, number> {
  const body = sol.slice(sol.indexOf(`library ${lib}`)).split('}')[0]!;
  return Object.fromEntries([...body.matchAll(/uint8 internal constant (\w+) = (\d+);/g)].map((m) => [m[1]!, Number(m[2])]));
}

describe('planCodec constants mirror ExecutorTypes.sol', () => {
  it('Strategy', () => expect(STRATEGY).toEqual(solConstants('Strategy')));
  it('FlashSource', () => expect(FLASH_SOURCE).toEqual(solConstants('FlashSource')));
  it('Venue', () => expect(VENUE).toEqual(solConstants('Venue')));
});

describe.skipIf(!existsSync(ARTIFACT))('executor ABI', () => {
  it('src/core/executorAbi.ts matches the forge artifact (run `forge build && npm run gen:abi`)', () => {
    expect(readFileSync(ABI_FILE, 'utf8')).toBe(renderAbi());
  });
});

const WETH = '0x4200000000000000000000000000000000000006';
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

const plan: Plan = {
  flashSource: FLASH_SOURCE.UNIV4,
  flashNative: false,
  flashToken: USDC,
  flashAmount: 20_000_000_000n,
  minProfit: 1_000_000n,
  deadline: 1_900_000_000n,
  hops: [
    { venue: VENUE.UNIV3, venueKey: '0x33128a8fC17869897dcE68Ed026d694621f6FDfD', pool: '0x0000000000000000000000000000000000000000', tokenIn: USDC, tokenOut: WETH, minOut: 1n, data: hopData.v3Fee(500) },
    {
      venue: VENUE.UNIV4,
      venueKey: '0x0000000000000000000000000000000000000000',
      pool: '0x0000000000000000000000000000000000000000',
      tokenIn: WETH,
      tokenOut: USDC,
      minOut: 1n,
      data: hopData.v4({ currency0: '0x0000000000000000000000000000000000000000', currency1: USDC, fee: 500, tickSpacing: 10, hooks: '0x0000000000000000000000000000000000000000' }),
    },
  ],
  extra: '0x',
  checks: [{ pool: '0xd0b53D9277642d899DF5C87A3966A349A798F224', minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n ** 160n - 1n }],
};

describe('execute calldata', () => {
  it('round-trips', () => {
    const data = encodeExecute(STRATEGY.CROSS_DEX, plan);
    expect(data.slice(0, 10)).toBe(toFunctionSelector('execute(uint8,bytes)'));
    const { strategyId, plan: decoded } = decodeExecute(data);
    expect(strategyId).toBe(STRATEGY.CROSS_DEX);
    expect(decoded).toEqual(plan);
  });

  it('rejects calldata for other functions', () => {
    expect(() => decodeExecute('0xdeadbeef')).toThrow();
  });

  it('decodes v4 hop data and liquidation params', () => {
    expect(decodeV4HopData(plan.hops[1]!.data).key.tickSpacing).toBe(10);
    const lp = { collateralAsset: WETH, debtAsset: USDC, user: '0x1111111111111111111111111111111111111111', debtToCover: 5n } as const;
    expect(decodeLiquidation(encodeLiquidation(lp))).toEqual(lp);
  });
});
