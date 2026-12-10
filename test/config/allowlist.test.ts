/**
 * The on-chain allowlist (contracts/script/allowlist/*.json, consumed by Deploy.s.sol and the
 * fork tests) must be generated from the same registry the engine and signer use.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALLOWLIST_DIR, VENUE_KIND, buildAllowlist, renderAllowlist } from '../../scripts/gen-allowlist.js';
import { CHAIN_KEYS } from '../../src/config/chains.js';

const solidityTypes = readFileSync(join(ALLOWLIST_DIR, '..', '..', 'src', 'libraries', 'ExecutorTypes.sol'), 'utf8');

describe.each(CHAIN_KEYS)('allowlist JSON: %s', (chain) => {
  it('is up to date with the registry (run `npm run gen:allowlist`)', () => {
    expect(readFileSync(join(ALLOWLIST_DIR, `${chain}.json`), 'utf8')).toBe(renderAllowlist(chain));
  });

  it('allowlists every ERC-4626 vault as both token and direct pool', () => {
    const a = buildAllowlist(chain);
    for (const v of a.protocols.erc4626 ?? []) {
      expect(a.tokens).toContain(v.address);
      expect(a.directPools).toContain(v.address);
    }
  });
});

describe('venue kind constants', () => {
  it.each(Object.entries(VENUE_KIND))('%s matches ExecutorTypes.sol', (name, value) => {
    expect(solidityTypes).toMatch(new RegExp(`uint8 internal constant ${name} = ${value};`));
  });
});
