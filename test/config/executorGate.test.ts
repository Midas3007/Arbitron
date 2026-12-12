import type { Address, PublicClient } from 'viem';
import { describe, expect, it } from 'vitest';
import { applyExecutorGate } from '../../src/config/executorGate.js';
import { TOKENS } from '../../src/config/registry/tokens.js';
import { getProtocols } from '../../src/config/registry/venues.js';

const EXEC = '0x00000000000000000000000000000000000e0ec0' as Address;

function client(o: { deny?: string[]; sushi?: boolean; fail?: boolean }): PublicClient {
  return {
    multicall: async ({ contracts }: { contracts: { functionName: string; args: [Address] }[] }) => {
      if (o.fail) throw new Error('rpc down');
      return contracts.map(({ functionName, args }) =>
        functionName === 'tokenAllowed'
          ? { status: 'success', result: !(o.deny ?? []).includes(args[0].toLowerCase()) }
          : { status: 'success', result: { kind: o.sushi ? 3 : 0, feeBps: 0, initCodeHash: '0x' } },
      );
    },
  } as unknown as PublicClient;
}

describe('executor gate', () => {
  const tokens = TOKENS.arbitrum;
  const p = getProtocols('arbitrum');

  it('drops Sushi until setVenue, and tokens the executor refuses', async () => {
    const arb = tokens.find((t) => t.symbol === 'ARB')!;
    const g = await applyExecutorGate(client({ deny: [arb.address.toLowerCase()] }), EXEC, tokens, p);
    expect(g.droppedVenues).toEqual(['sushiV2', 'sushiV3', 'ramsesV3', 'camelotV2', 'camelotV3']);
    expect(g.protocols.sushiV3).toBeUndefined();
    expect(g.protocols.uniswapV3).toBeDefined();
    expect(g.droppedTokens).toEqual(['ARB']);
  });

  it('keeps everything once registered, when the read fails, or with no executor', async () => {
    expect((await applyExecutorGate(client({ sushi: true }), EXEC, tokens, p)).droppedVenues).toEqual([]);
    const failed = await applyExecutorGate(client({ fail: true }), EXEC, tokens, p);
    expect(failed.protocols.sushiV2).toBeDefined();
    expect(failed.tokens).toHaveLength(tokens.length);
    expect((await applyExecutorGate(client({}), undefined, tokens, p)).protocols.sushiV2).toBeDefined();
  });
});
