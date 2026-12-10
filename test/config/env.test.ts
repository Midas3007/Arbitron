import { describe, expect, it } from 'vitest';
import { loadEngineEnv } from '../../src/config/env.js';
import { broadcasterConfigFromEnv } from '../../src/core/broadcasterConfig.js';

const base = {
  BASE_HTTP_RPC_URLS: 'https://example.invalid',
  BASE_WS_RPC_URL: 'wss://example.invalid',
  ARBITRUM_HTTP_RPC_URLS: 'https://example.invalid',
  ARBITRUM_WS_RPC_URL: 'wss://example.invalid',
};

describe('engine env', () => {
  it('defaults: approved field-notes settings on, still dry-run', () => {
    const e = loadEngineEnv(base);
    expect(e.DRY_RUN).toBe(true);
    expect(e.TIP_MODE).toBe('all-in');
    expect(e.USE_MEASURED_GAS).toBe(true);
    expect(e.PRICE_CHECK_TOLERANCE_BPS).toBe(10);
    expect(e.UNCHECKED_MAX_PRIORITY_FEE_GWEI).toBe(0.5);
    expect(e.MAX_IN_FLIGHT).toBe(2);
    const c = broadcasterConfigFromEnv(e);
    expect(c.uncheckedMaxPriorityFeePerGas).toBe(500_000_000n);
    expect(c.maxPriorityFeePerGas).toBe(5_000_000_000n);
  });
  it('an empty UNCHECKED cap falls back to the 0.5 gwei default, never to zero', () => {
    expect(loadEngineEnv({ ...base, UNCHECKED_MAX_PRIORITY_FEE_GWEI: '' }).UNCHECKED_MAX_PRIORITY_FEE_GWEI).toBe(0.5);
  });
  it.each([
    ['PRIORITY_FEE_MAX_PROFIT_SHARE_BPS', '7000'],
    ['MAX_PRIORITY_FEE_GWEI', '1000'],
    ['TX_DEADLINE_SEC', '600'],
    ['PRICE_CHECK_TOLERANCE_BPS', '-1'],
  ])('refuses out-of-range %s=%s', (k, v) => {
    expect(() => loadEngineEnv({ ...base, [k]: v })).toThrow();
  });
  it('refuses to boot with a signer secret in the engine env', () => {
    expect(() => loadEngineEnv({ ...base, EXECUTOR_PRIVATE_KEY: '0xabc' })).toThrow(/signer secrets/);
  });
});
