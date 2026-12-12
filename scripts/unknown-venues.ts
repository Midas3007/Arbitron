/**
 * TODO §5b: which DEXes do multi-swap (likely arbitrage) transactions use that the engine still
 * doesn't know, now that SushiSwap, Camelot and Ramses V3 are in the registry? Read-only.
 *
 *   npx tsx scripts/unknown-venues.ts arbitrum            # last 14,400 blocks (~1 h on Arbitrum)
 *   npx tsx scripts/unknown-venues.ts arbitrum --blocks 50000
 *
 * Reads every Swap log (Uniswap V2 / V3 / Algebra / Pancake / Aerodrome shapes) in the window,
 * asks each pool for factory(), and groups by factory. A factory we don't list is a venue we miss;
 * "multi-swap txs" counts transactions with swaps on 2+ pools, which is where arbitrage sits.
 * Factory addresses are printed so they can be checked on the explorer before anything is added.
 */
import 'dotenv/config';
import { createPublicClient, http, parseAbi, type Address, type Hex, type Log, type PublicClient } from 'viem';
import { CHAINS } from '../src/config/chains.js';
import { getProtocols } from '../src/config/registry/venues.js';
import { SWAP_TOPIC } from '../src/monitoring/raceMeter.js';

type Chain = 'arbitrum' | 'base';
const PUBLIC_RPC = { arbitrum: 'https://arb1.arbitrum.io/rpc', base: 'https://mainnet.base.org' } as const;
const FACTORY = parseAbi(['function factory() view returns (address)']);

/** Every address-valued field anywhere in the registry entry (factories, deployers, pool manager). */
function knownAddresses(o: unknown, out = new Map<string, string>(), path = ''): Map<string, string> {
  if (typeof o === 'string' && /^0x[0-9a-fA-F]{40}$/.test(o)) out.set(o.toLowerCase(), path);
  else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) knownAddresses(v, out, path ? `${path}.${k}` : k);
  return out;
}

async function logsIn(c: PublicClient, from: bigint, to: bigint): Promise<Log[]> {
  const topics = [SWAP_TOPIC.UNIV2, SWAP_TOPIC.AERO, SWAP_TOPIC.V3, SWAP_TOPIC.PCS] as Hex[];
  const out: Log[] = [];
  let step = 2_000n;
  for (let cur = from; cur <= to; ) {
    const end = cur + step - 1n > to ? to : cur + step - 1n;
    try {
      out.push(...((await c.request({ method: 'eth_getLogs', params: [{ fromBlock: `0x${cur.toString(16)}`, toBlock: `0x${end.toString(16)}`, topics: [topics] }] })) as Log[]));
      cur = end + 1n;
    } catch (e) {
      if (step <= 50n) throw e;
      step /= 2n;
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const chain = args.find((a): a is Chain => a === 'arbitrum' || a === 'base');
  if (!chain) throw new Error('usage: unknown-venues.ts <arbitrum|base> [--blocks N]');
  const bi = args.indexOf('--blocks');
  const span = BigInt(bi >= 0 ? Number(args[bi + 1]) : 14_400);
  const cfg = CHAINS[chain];
  const url = process.env[cfg.rpcEnv.http]?.split(',')[0]?.trim() || PUBLIC_RPC[chain];
  const c = createPublicClient({ transport: http(url, { timeout: 30_000, retryCount: 2 }), batch: { multicall: true } }) as PublicClient;
  const known = knownAddresses(getProtocols(chain));

  const to = await c.getBlockNumber();
  const from = to - span + 1n;
  process.stderr.write(`${chain}: reading swaps in blocks ${from}..${to}\n`);
  const logs = await logsIn(c, from, to);

  const pools = [...new Set(logs.map((l) => l.address.toLowerCase()))];
  const factoryOf = new Map<string, string>();
  for (let i = 0; i < pools.length; i += 200) {
    const chunk = pools.slice(i, i + 200);
    const res = await c.multicall({ contracts: chunk.map((p) => ({ address: p as Address, abi: FACTORY, functionName: 'factory' as const })), allowFailure: true });
    chunk.forEach((p, j) => factoryOf.set(p, res[j]?.status === 'success' ? String(res[j]!.result).toLowerCase() : 'no factory()'));
  }

  const txPools = new Map<string, Set<string>>();
  for (const l of logs) {
    const h = (l.transactionHash ?? '').toLowerCase();
    txPools.set(h, (txPools.get(h) ?? new Set()).add(l.address.toLowerCase()));
  }
  const multi = new Set([...txPools].filter(([, ps]) => ps.size >= 2).map(([h]) => h));

  const rows = new Map<string, { pools: Set<string>; swaps: number; multiTx: Set<string> }>();
  for (const l of logs) {
    const f = factoryOf.get(l.address.toLowerCase()) ?? 'unknown';
    const r = rows.get(f) ?? { pools: new Set(), swaps: 0, multiTx: new Set() };
    r.pools.add(l.address.toLowerCase());
    r.swaps++;
    const h = (l.transactionHash ?? '').toLowerCase();
    if (multi.has(h)) r.multiTx.add(h);
    rows.set(f, r);
  }

  const sorted = [...rows].sort((a, b) => b[1].multiTx.size - a[1].multiTx.size);
  console.log(`\n${chain}, ${span} blocks, ${logs.length} swaps, ${multi.size} multi-swap txs`);
  console.log('known  factory                                     pools  swaps  multi-swap txs  registry entry');
  for (const [f, r] of sorted.slice(0, 40)) {
    const k = known.get(f);
    console.log(`${k ? ' yes ' : ' NO  '}  ${f.padEnd(42)}  ${String(r.pools.size).padStart(5)}  ${String(r.swaps).padStart(5)}  ${String(r.multiTx.size).padStart(14)}  ${k ?? ''}`);
  }
  const missed = sorted.filter(([f]) => !known.has(f));
  const missedTx = new Set(missed.flatMap(([, r]) => [...r.multiTx]));
  console.log(`\nUnknown factories: ${missed.length}, touching ${missedTx.size} of ${multi.size} multi-swap txs.`);
  console.log('Look each NO factory up on the explorer; one with many multi-swap txs and a Uniswap-style interface is a candidate venue.');
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
