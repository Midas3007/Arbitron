/**
 * Generates contracts/script/allowlist/<chain>.json from the TypeScript registry, so the
 * on-chain allowlist (Deploy.s.sol) and the fork tests use exactly the same addresses as
 * the engine and the signer.
 *
 *   npm run gen:allowlist
 *
 * test/config/allowlist.test.ts fails if the committed JSON is out of date.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Address, Hex } from 'viem';
import { ZERO_ADDRESS } from '../src/config/address.js';
import { CHAINS, CHAIN_KEYS } from '../src/config/chains.js';
import { TOKENS } from '../src/config/registry/tokens.js';
import { PROTOCOLS } from '../src/config/registry/venues.js';
import type { ChainKey, ChainProtocols, TokenInfo } from '../src/config/types.js';

/** Must match `Venue` in contracts/src/libraries/ExecutorTypes.sol. */
export const VENUE_KIND = { UNIV2: 1, AERODROME_V2: 2, UNIV3: 3, PANCAKE_V3: 4, SLIPSTREAM: 5 } as const;

const ZERO_HASH: Hex = `0x${'0'.repeat(64)}`;

/** Keys are alphabetical: forge's parseJson decodes structs in alphabetical key order. */
interface VenueEntry {
  feeBps: number;
  initCodeHash: Hex;
  key: Address;
  kind: number;
}

export function buildAllowlist(chain: ChainKey) {
  const cfg = CHAINS[chain];
  const p = PROTOCOLS[chain] as ChainProtocols;
  const tokens = TOKENS[chain] as readonly TokenInfo[];
  const vaults = p.erc4626 ?? [];

  const venues: VenueEntry[] = [];
  if (p.uniswapV2) {
    venues.push({ feeBps: p.uniswapV2.feeBps, initCodeHash: p.uniswapV2.pairInitCodeHash, key: p.uniswapV2.factory, kind: VENUE_KIND.UNIV2 });
  }
  if (p.aerodromeV2) {
    venues.push({ feeBps: 0, initCodeHash: ZERO_HASH, key: p.aerodromeV2.poolFactory, kind: VENUE_KIND.AERODROME_V2 });
  }
  if (p.uniswapV3) {
    venues.push({ feeBps: 0, initCodeHash: p.uniswapV3.poolInitCodeHash, key: p.uniswapV3.poolDeployer, kind: VENUE_KIND.UNIV3 });
  }
  if (p.pancakeV3) {
    // Pancake pools are CREATE2-deployed by the PoolDeployer, so that is the venue key.
    venues.push({ feeBps: 0, initCodeHash: p.pancakeV3.poolInitCodeHash, key: p.pancakeV3.poolDeployer, kind: VENUE_KIND.PANCAKE_V3 });
  }
  for (const f of p.slipstream?.factories ?? []) {
    venues.push({ feeBps: 0, initCodeHash: ZERO_HASH, key: f, kind: VENUE_KIND.SLIPSTREAM });
  }

  const tokenMap: Record<string, Address> = {};
  for (const t of tokens) tokenMap[t.symbol.replace(/\./g, '_')] = t.address;

  return {
    chainId: cfg.chainId,
    wrappedNative: cfg.wrappedNative,
    poolManager: p.uniswapV4?.poolManager ?? ZERO_ADDRESS,
    balancerV2Vault: p.balancerV2?.vault ?? ZERO_ADDRESS,
    balancerV3Vault: p.balancerV3?.vault ?? ZERO_ADDRESS,
    aavePool: p.aaveV3?.pool ?? ZERO_ADDRESS,
    // ERC-4626 share tokens are allowlisted too: the executor holds them between legs.
    tokens: [...tokens.map((t) => t.address), ...vaults.map((v) => v.address)],
    directPools: [...(p.curve?.pools ?? []).map((c) => c.address), ...vaults.map((v) => v.address)],
    v4Hooks: [] as Address[],
    venues,
    tokenMap,
    protocols: p,
  };
}

export function renderAllowlist(chain: ChainKey): string {
  return `${JSON.stringify(buildAllowlist(chain), null, 2)}\n`;
}

export const ALLOWLIST_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'contracts', 'script', 'allowlist');

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  mkdirSync(ALLOWLIST_DIR, { recursive: true });
  for (const chain of CHAIN_KEYS) {
    const file = join(ALLOWLIST_DIR, `${chain}.json`);
    writeFileSync(file, renderAllowlist(chain));
    console.log(`wrote ${file}`);
  }
}
