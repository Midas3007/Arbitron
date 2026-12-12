/**
 * Prints the owner-wallet calls the TODO's §5 steps need, exactly, for the owner to send. Sends
 * nothing and holds no key.
 *
 *   npx tsx scripts/owner-calls.ts <arbitrum|base> venues                 # setVenue for SushiSwap V2 + V3
 *   npx tsx scripts/owner-calls.ts <arbitrum|base> tokens LINK,GHO,AAVE   # setTokens(..., true) for candidates
 *
 * Executor address: ARBITRUM_EXECUTOR_ADDRESS / BASE_EXECUTOR_ADDRESS (as in Railway).
 * Output: the decoded call, the raw calldata (for a wallet's "custom data" field), and a `cast send`
 * line that asks for the key interactively (never put a key in a command line).
 */
import 'dotenv/config';
import { encodeFunctionData, parseAbi, type Address } from 'viem';
import { VENUE_KIND } from '../src/config/allowlist.js';
import { CANDIDATE_TOKENS } from '../src/config/registry/candidates.js';
import { getProtocols } from '../src/config/registry/venues.js';

const ABI = parseAbi([
  'function setTokens(address[] tokens, bool allowed)',
  'function setVenue(address key, uint8 kind, uint16 feeBps, bytes32 initCodeHash)',
]);
const RPC_HINT = { arbitrum: 'https://arb1.arbitrum.io/rpc', base: 'https://mainnet.base.org' } as const;

function print(chain: 'arbitrum' | 'base', executor: string, what: string, data: `0x${string}`, sig: string, args: string[]) {
  console.log(`\n# ${what}`);
  console.log(`to:       ${executor}  (${chain} executor)`);
  console.log(`value:    0`);
  console.log(`calldata: ${data}`);
  console.log(`cast send ${executor} '${sig}' ${args.map((a) => `'${a}'`).join(' ')} --rpc-url ${RPC_HINT[chain]} --interactive`);
}

function main() {
  const [chain, what, list] = process.argv.slice(2) as ['arbitrum' | 'base', string, string | undefined];
  if (chain !== 'arbitrum' && chain !== 'base') throw new Error('usage: owner-calls.ts <arbitrum|base> <venues|tokens> [SYMBOLS]');
  const executor = process.env[`${chain.toUpperCase()}_EXECUTOR_ADDRESS`] ?? '<EXECUTOR_ADDRESS>';
  const p = getProtocols(chain);
  if (what === 'venues') {
    const ZERO_HASH = `0x${'0'.repeat(64)}` as const;
    const list: (readonly [string, `0x${string}`, number, number, `0x${string}`])[] = [
      ['SushiSwap V2', p.sushiV2!.factory, VENUE_KIND.UNIV2, p.sushiV2!.feeBps, p.sushiV2!.pairInitCodeHash],
      ['SushiSwap V3', p.sushiV3!.poolDeployer, VENUE_KIND.UNIV3, 0, p.sushiV3!.poolInitCodeHash],
    ];
    if (p.ramsesV3) list.push(['Ramses V3', p.ramsesV3.poolDeployer, VENUE_KIND.UNIV3, 0, p.ramsesV3.poolInitCodeHash]);
    // Kinds 11 and 12 exist only in the 12 Dec executor: a fresh deploy seeds them from the allowlist
    // JSON, so these two calls are only needed if that deploy didn't.
    if (p.camelotV2) list.push(['Camelot V2 (new executor only)', p.camelotV2.factory, VENUE_KIND.CAMELOT_V2, 0, ZERO_HASH]);
    if (p.camelotV3) list.push(['Camelot V3 / Algebra (new executor only)', p.camelotV3.factory, VENUE_KIND.ALGEBRA, 0, ZERO_HASH]);
    for (const [name, key, kind, fee, hash] of list) {
      const data = encodeFunctionData({ abi: ABI, functionName: 'setVenue', args: [key, kind, fee, hash] });
      print(chain, executor, `setVenue: ${name}`, data, 'setVenue(address,uint8,uint16,bytes32)', [key, String(kind), String(fee), hash]);
    }
    return;
  }
  if (what === 'tokens') {
    const wanted = (list ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const cands = CANDIDATE_TOKENS[chain].filter((c) => wanted.includes(c.symbol));
    const missing = wanted.filter((w) => !cands.some((c) => c.symbol === w));
    if (missing.length) throw new Error(`not candidates on ${chain}: ${missing.join(', ')}`);
    if (!cands.length) throw new Error('name at least one candidate symbol');
    const addrs = cands.map((c) => c.address) as Address[];
    const data = encodeFunctionData({ abi: ABI, functionName: 'setTokens', args: [addrs, true] });
    print(chain, executor, `setTokens: ${cands.map((c) => c.symbol).join(', ')}`, data, 'setTokens(address[],bool)', [`[${addrs.join(',')}]`, 'true']);
    return;
  }
  throw new Error('second argument: venues or tokens');
}

main();
