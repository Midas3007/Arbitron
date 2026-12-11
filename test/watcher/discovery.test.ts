import { decodeFunctionData, encodeFunctionResult, parseAbi, zeroAddress, type Address, type Hex, type PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import { PROTOCOLS } from '../../src/config/registry/venues.js';
import { discoverPools } from '../../src/watcher/stateReader.js';

const MC3 = '0xcA11bde05977b3631167028862bE2a173976CA11' as Address;
const MC3_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
]);
const LIQ = parseAbi(['function getLiquidity(bytes32) view returns (uint128)']);
const WETH = '0x4200000000000000000000000000000000000006' as Address;
const cbETH = '0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22' as Address; // sorts below WETH

describe('discoverPools: Uniswap v4 native-ETH pools', () => {
  it('orders token0/token1 like the PoolKey (ETH first) even when the paired token sorts below WETH', async () => {
    const client = {
      chain: { contracts: { multicall3: { address: MC3 } } },
      call: async ({ data }: { data: Hex }) => {
        const { args } = decodeFunctionData({ abi: MC3_ABI, data });
        const results = (args[0] as readonly { callData: Hex }[]).map(() => ({ success: true, returnData: encodeFunctionResult({ abi: LIQ, functionName: 'getLiquidity', result: 1n }) }));
        return { data: encodeFunctionResult({ abi: MC3_ABI, functionName: 'aggregate3', result: results }) };
      },
    } as unknown as PublicClient;
    const p = PROTOCOLS.base;
    const only = { uniswapV4: p.uniswapV4 } as unknown as typeof p;
    const metas = await discoverPools({ client }, only, [cbETH, WETH], WETH);
    const native = metas.filter((m) => m.v4!.key.currency0 === zeroAddress);
    const wrapped = metas.filter((m) => m.v4!.key.currency0 !== zeroAddress);
    expect(native.length).toBeGreaterThan(0);
    for (const m of native) {
      expect(m.token0).toBe(WETH);
      expect(m.token1).toBe(cbETH);
      expect(m.v4!.key.currency1).toBe(cbETH);
    }
    for (const m of wrapped) {
      expect([m.token0, m.token1]).toEqual([m.v4!.key.currency0, m.v4!.key.currency1]);
    }
  });
});
