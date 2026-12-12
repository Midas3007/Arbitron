/**
 * Retiring an executor (TODO §2.4): prints the owner-wallet calls that pause it and move whatever
 * it still holds to the owner wallet. Read-only: it reads balances, sends nothing, holds no key.
 *
 *   npx tsx scripts/drain-executor.ts <arbitrum|base> <OLD_EXECUTOR> <OWNER_WALLET>
 *
 * RPC: ARBITRUM_HTTP_RPC_URLS / BASE_HTTP_RPC_URLS (first URL), else the public RPC.
 * Checks every registry token plus the token candidates and native ETH.
 */
import 'dotenv/config';
import { createPublicClient, formatUnits, http, isAddress, parseAbi, type Address, type PublicClient } from 'viem';
import { CHAINS } from '../src/config/chains.js';
import { CANDIDATE_TOKENS } from '../src/config/registry/candidates.js';
import { TOKENS } from '../src/config/registry/tokens.js';

type Chain = 'arbitrum' | 'base';
const PUBLIC_RPC = { arbitrum: 'https://arb1.arbitrum.io/rpc', base: 'https://mainnet.base.org' } as const;
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)']);
const EXEC = parseAbi(['function owner() view returns (address)', 'function paused() view returns (bool)']);

async function main(): Promise<void> {
  const [chain, old, owner] = process.argv.slice(2) as [Chain, string, string];
  if ((chain !== 'arbitrum' && chain !== 'base') || !isAddress(old ?? '') || !isAddress(owner ?? '')) {
    throw new Error('usage: drain-executor.ts <arbitrum|base> <OLD_EXECUTOR> <OWNER_WALLET>');
  }
  const cfg = CHAINS[chain];
  const url = process.env[cfg.rpcEnv.http]?.split(',')[0]?.trim() || PUBLIC_RPC[chain];
  const c = createPublicClient({ transport: http(url, { timeout: 20_000 }) }) as PublicClient;
  const rpc = PUBLIC_RPC[chain];

  const realOwner = await c.readContract({ address: old as Address, abi: EXEC, functionName: 'owner' });
  if (realOwner.toLowerCase() !== owner.toLowerCase()) throw new Error(`${old} is owned by ${realOwner}, not ${owner}: stop and check the addresses`);
  const paused = await c.readContract({ address: old as Address, abi: EXEC, functionName: 'paused' });

  console.log(`# ${chain}: retire ${old}, everything goes to ${owner}`);
  if (!paused) console.log(`\n# 1. Pause it\ncast send ${old} 'setPaused(bool)' true --rpc-url ${rpc} --interactive`);
  else console.log('\n# 1. Already paused');

  console.log('\n# 2. Move what it holds');
  const seen = new Set<string>();
  const tokens = [...TOKENS[chain], ...CANDIDATE_TOKENS[chain]].filter((t) => !seen.has(t.address.toLowerCase()) && seen.add(t.address.toLowerCase()));
  let any = false;
  for (const t of tokens) {
    const bal = await c.readContract({ address: t.address, abi: ERC20, functionName: 'balanceOf', args: [old as Address] }).catch(() => 0n);
    if (bal === 0n) continue;
    any = true;
    console.log(`# ${t.symbol}: ${formatUnits(bal, t.decimals)}`);
    console.log(`cast send ${old} 'withdraw(address,address,uint256)' ${t.address} ${owner} ${bal} --rpc-url ${rpc} --interactive`);
  }
  const eth = await c.getBalance({ address: old as Address });
  if (eth > 0n) {
    any = true;
    console.log(`# ETH: ${formatUnits(eth, 18)}`);
    console.log(`cast send ${old} 'withdrawNative(address,uint256)' ${owner} ${eth} --rpc-url ${rpc} --interactive`);
  }
  if (!any) console.log('# Nothing to move: the executor holds no listed token and no ETH.');
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
