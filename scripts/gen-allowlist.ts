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
import { buildAllowlist } from '../src/config/allowlist.js';
import { CHAIN_KEYS } from '../src/config/chains.js';
import type { ChainKey } from '../src/config/types.js';

export { VENUE_KIND, buildAllowlist } from '../src/config/allowlist.js';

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
