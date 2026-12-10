/**
 * Offline registry consistency tests (no RPC). On-chain checks live in
 * scripts/verify-registry.ts.
 */
import { describe, expect, it } from 'vitest';
import { CHAINS, CHAIN_KEYS } from '../../src/config/chains.js';
import { assertNoSignerSecrets, loadEngineEnv } from '../../src/config/env.js';
import { DENYLIST, TOKENS, getToken, hubTokens } from '../../src/config/registry/tokens.js';
import { FLASH_LOAN_WATERFALL, PROTOCOLS, venueAllowlist } from '../../src/config/registry/venues.js';
import type { ChainProtocols, TokenInfo } from '../../src/config/types.js';

const lc = (s: string) => s.toLowerCase();

describe.each(CHAIN_KEYS)('registry: %s', (chain) => {
  const tokens = TOKENS[chain] as readonly TokenInfo[];
  const p = PROTOCOLS[chain] as ChainProtocols;

  it('has unique token addresses and symbols', () => {
    expect(new Set(tokens.map((t) => lc(t.address))).size).toBe(tokens.length);
    expect(new Set(tokens.map((t) => t.symbol)).size).toBe(tokens.length);
  });

  it('registers the wrapped native token', () => {
    expect(getToken(chain, CHAINS[chain].wrappedNative)).toBeDefined();
  });

  it('has at least three routing hubs for triangular arbitrage', () => {
    expect(hubTokens(chain).length).toBeGreaterThanOrEqual(3);
  });

  it('has no overlap between allowlist and denylist', () => {
    const allowed = new Set(tokens.map((t) => lc(t.address)));
    for (const d of DENYLIST[chain]) expect(allowed.has(lc(d.address))).toBe(false);
  });

  it('only lists ERC-4626 vaults whose asset is a registered token', () => {
    for (const v of p.erc4626 ?? []) expect(getToken(chain, v.asset), v.symbol).toBeDefined();
  });

  it('does not mark bridged yield tokens as vault shares', () => {
    for (const t of tokens.filter((x) => x.class === 'yield-bridged')) {
      expect((p.erc4626 ?? []).some((v) => lc(v.address) === lc(t.address))).toBe(false);
    }
  });

  it('orders the flash-loan waterfall zero-fee first and every source is allowlisted', () => {
    const w = FLASH_LOAN_WATERFALL[chain];
    expect(w.length).toBeGreaterThan(0);
    const fees = w.map((s) => s.expectedFeeBps);
    expect([...fees].sort((a, b) => a - b)).toEqual(fees);
    const allow = new Set(venueAllowlist(chain).map(lc));
    for (const s of w) expect(allow.has(lc(s.address)), s.kind).toBe(true);
  });

  it('contains no zero addresses in the venue allowlist', () => {
    expect(venueAllowlist(chain)).not.toContain('0x0000000000000000000000000000000000000000');
  });
});

describe('chain flags', () => {
  it('enables only verified chains', () => {
    for (const c of Object.values(CHAINS)) if (c.enabled) expect(c.status).toBe('verified');
  });
  it('gives Base 200ms blocks and an OP-stack L1 fee oracle', () => {
    expect(CHAINS.base.blockTimeMs).toBe(200);
    expect(CHAINS.base.l1Fee.kind).toBe('opStack');
    expect(CHAINS.arbitrum.l1Fee.kind).toBe('arbitrum');
  });
});

describe('env isolation', () => {
  const engineEnv = {
    BASE_HTTP_RPC_URLS: 'https://a.example,https://b.example',
    BASE_WS_RPC_URL: 'wss://a.example',
    ARBITRUM_HTTP_RPC_URLS: 'https://c.example',
    ARBITRUM_WS_RPC_URL: 'wss://c.example',
  };

  it('refuses to boot when a signer secret is visible', () => {
    expect(() => assertNoSignerSecrets({ EXECUTOR_PRIVATE_KEY: '0xabc' })).toThrow(/signer secrets/);
    expect(() => loadEngineEnv({ ...engineEnv, SIGNER_KMS_KEY_ID: 'x' })).toThrow(/signer secrets/);
  });

  it('defaults to DRY_RUN and parses fallback RPC lists', () => {
    const env = loadEngineEnv(engineEnv);
    expect(env.DRY_RUN).toBe(true);
    expect(env.chains.base?.httpUrls).toHaveLength(2);
  });

  it('rejects template chains in ENABLED_CHAINS', () => {
    expect(() => loadEngineEnv({ ...engineEnv, ENABLED_CHAINS: 'base,polygon' })).toThrow(/disabled/);
  });

  it('requires an executor address to go live', () => {
    expect(() => loadEngineEnv({ ...engineEnv, DRY_RUN: 'false' })).toThrow(/EXECUTOR_ADDRESS/);
  });
});
