import { describe, expect, it } from 'vitest';
import { DEFAULT_TARGETS, envTargets, formatReport, hostOf, stats } from '../../src/tools/regionProbe.js';

describe('region probe', () => {
  it('stats: median and p90', () => {
    expect(stats([])).toBeNull();
    expect(stats([5, 1, 3])).toEqual({ n: 3, min: 1, median: 3, p90: 5 });
    const s = stats(Array.from({ length: 10 }, (_, i) => i + 1))!;
    expect(s.median).toBe(6);
    expect(s.p90).toBe(9);
  });

  it('never prints an RPC path (API keys live there)', () => {
    expect(hostOf('https://arb-mainnet.g.alchemy.com/v2/SECRETKEY')).toBe('arb-mainnet.g.alchemy.com');
    const t = envTargets({ ARBITRUM_HTTP_RPC_URLS: 'https://arb-mainnet.g.alchemy.com/v2/SECRETKEY, https://arb1.arbitrum.io/rpc' });
    expect(t).toHaveLength(1); // the default sequencer URL isn't probed twice
    const report = formatReport('us-east4', [{ target: t[0]!, host: hostOf(t[0]!.url), rpc: stats([10, 12, 11]) }]);
    expect(report).not.toContain('SECRETKEY');
    expect(report).toContain('Arbitrum sequencer unreachable');
  });

  it('reports the Arbitrum sequencer median as the deciding number', () => {
    const r = formatReport('europe-west4', [{ target: DEFAULT_TARGETS[0]!, host: 'arb1.arbitrum.io', tcp: stats([2]), rpc: stats([3, 4, 5]) }]);
    expect(r).toContain('RESULT europe-west4: Arbitrum sequencer median 4.0 ms');
  });
});
