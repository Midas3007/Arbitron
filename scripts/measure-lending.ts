/**
 * TODO §3 and §7: count liquidations per lending venue over the last N days, straight from chain
 * logs (a second source next to the 11 Dec data provider). Read-only: no key, sends nothing.
 *
 *   npx tsx scripts/measure-lending.ts arbitrum            # 60 days
 *   npx tsx scripts/measure-lending.ts base --days 60
 *
 * RPC: ARBITRUM_HTTP_RPC_URLS / BASE_HTTP_RPC_URLS (first URL), else the public RPC. Public RPCs
 * cap log ranges, so the script halves the range on errors; a paid RPC is much faster.
 *
 * Dollar column (at today's oracle prices, so approximate):
 *   Aave V3      bonus = seized collateral value - debt repaid, both via the Aave oracle
 *   Morpho Blue  bonus = seized collateral value (market oracle) - repaid, loan token via Aave oracle
 *   Compound III "collateral absorbed" = the protocol's own usdValue (the buy-side discount is extra)
 *   others       count only
 */
import 'dotenv/config';
import { createPublicClient, http, parseAbi, type Address, type Log, type PublicClient } from 'viem';
import { CHAINS } from '../src/config/chains.js';
import { getProtocols } from '../src/config/registry/venues.js';
import { classifyLog, formatRows, LENDING_TOPICS, summarize, type LiqRecord } from '../src/tools/lendingCount.js';

type Chain = 'arbitrum' | 'base';
const PUBLIC_RPC = { arbitrum: 'https://arb1.arbitrum.io/rpc', base: 'https://mainnet.base.org' } as const;
/** Moonwell's comptroller on Base, from moonwell-contracts-v2 chains/8453.json (UNITROLLER). */
const MOONWELL_BASE = '0xfbb21d0380bee3312b33c4353c8936a0f13ef26c';

const ORACLE = parseAbi(['function getAssetPrice(address) view returns (uint256)']);
const ERC20 = parseAbi(['function decimals() view returns (uint8)']);
const MTOKEN = parseAbi(['function comptroller() view returns (address)']);
const MORPHO = parseAbi(['function idToMarketParams(bytes32) view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)']);
const MORPHO_ORACLE = parseAbi(['function price() view returns (uint256)']);

async function startBlock(c: PublicClient, days: number, blockTimeMs: number): Promise<bigint> {
  const head = await c.getBlock();
  const target = Number(head.timestamp) - days * 86_400;
  let guess = head.number - BigInt(Math.round((days * 86_400_000) / blockTimeMs));
  // Two proportional corrections are enough: block times drift, they don't jump.
  for (let i = 0; i < 3 && guess > 0n; i++) {
    const b = await c.getBlock({ blockNumber: guess });
    const secsPerBlock = (Number(head.timestamp) - Number(b.timestamp)) / Number(head.number - guess);
    const err = Number(b.timestamp) - target;
    if (Math.abs(err) < 600) break;
    guess -= BigInt(Math.round(err / secsPerBlock));
  }
  return guess < 0n ? 0n : guess;
}

async function scan(c: PublicClient, from: bigint, to: bigint, onLogs: (l: Log[]) => void): Promise<void> {
  let step = 200_000n;
  let cur = from;
  let done = 0;
  while (cur <= to) {
    const end = cur + step - 1n > to ? to : cur + step - 1n;
    try {
      const logs = (await c.request({
        method: 'eth_getLogs',
        params: [{ fromBlock: `0x${cur.toString(16)}`, toBlock: `0x${end.toString(16)}`, topics: [LENDING_TOPICS] }],
      })) as Log[];
      onLogs(logs.map((l) => ({ ...l, blockNumber: BigInt(l.blockNumber as unknown as string) })));
      cur = end + 1n;
      if (step < 2_000_000n) step = (step * 3n) / 2n;
      const pct = Math.floor((Number(cur - from) / Number(to - from + 1n)) * 100);
      if (pct >= done + 10) {
        done = pct - (pct % 10);
        process.stderr.write(`  ${done}%\n`);
      }
    } catch (e) {
      if (step <= 500n) throw e;
      step /= 2n;
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const chain = args.find((a): a is Chain => a === 'arbitrum' || a === 'base');
  if (!chain) throw new Error('usage: measure-lending.ts <arbitrum|base> [--days 60]');
  const di = args.indexOf('--days');
  const days = di >= 0 ? Number(args[di + 1]) : 60;
  const cfg = CHAINS[chain];
  const url = process.env[cfg.rpcEnv.http]?.split(',')[0]?.trim() || PUBLIC_RPC[chain];
  const c = createPublicClient({ transport: http(url, { timeout: 30_000, retryCount: 2 }) }) as PublicClient;
  const p = getProtocols(chain);
  const known = { aavePool: p.aaveV3?.pool, morpho: p.morphoBlue?.address };

  const to = await c.getBlockNumber();
  const from = await startBlock(c, days, cfg.blockTimeMs);
  process.stderr.write(`${chain}: blocks ${from}..${to} (${days} days)\n`);
  const records: LiqRecord[] = [];
  await scan(c, from, to, (logs) => {
    for (const l of logs) {
      const r = classifyLog(l, known);
      if (r) records.push(r);
    }
  });

  // Compound v2 forks: name Moonwell by its comptroller, group the rest by comptroller address.
  const comp = new Map<string, string>();
  for (const e of new Set(records.filter((r) => r.venue === 'Compound v2 forks').map((r) => r.emitter.toLowerCase()))) {
    const ct = await c.readContract({ address: e as Address, abi: MTOKEN, functionName: 'comptroller' }).catch(() => undefined);
    comp.set(e, ct ? (ct.toLowerCase() === MOONWELL_BASE && chain === 'base' ? 'Moonwell' : `Compound v2 fork ${ct.slice(0, 10)}`) : 'Compound v2 fork (unknown)');
  }
  for (const r of records) if (r.venue === 'Compound v2 forks') r.venue = comp.get(r.emitter.toLowerCase()) ?? r.venue;

  // Valuation helpers (today's prices).
  const price = new Map<string, number | undefined>();
  const usdPrice = async (t: Address): Promise<number | undefined> => {
    const k = t.toLowerCase();
    if (!price.has(k)) {
      const raw = p.aaveV3 ? await c.readContract({ address: p.aaveV3.oracle, abi: ORACLE, functionName: 'getAssetPrice', args: [t] }).catch(() => 0n) : 0n;
      price.set(k, raw > 0n ? Number(raw) / 1e8 : undefined);
    }
    return price.get(k);
  };
  const decs = new Map<string, number>();
  const decimals = async (t: Address): Promise<number> => {
    const k = t.toLowerCase();
    if (!decs.has(k)) decs.set(k, Number(await c.readContract({ address: t, abi: ERC20, functionName: 'decimals' }).catch(() => 18)));
    return decs.get(k)!;
  };
  const markets = new Map<string, { loan: Address; loanDec: number; px?: number } | null>();
  const value = new Map<LiqRecord, number>();
  for (const r of records) {
    const a = r.args as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    if (r.venue === 'Aave V3') {
      const [pc, pd] = [await usdPrice(a.collateralAsset), await usdPrice(a.debtAsset)];
      if (pc === undefined || pd === undefined) continue;
      const v = (Number(a.liquidatedCollateralAmount) / 10 ** (await decimals(a.collateralAsset))) * pc - (Number(a.debtToCover) / 10 ** (await decimals(a.debtAsset))) * pd;
      value.set(r, v);
    } else if (r.venue === 'Morpho Blue') {
      const id = a.id as string;
      if (!markets.has(id)) {
        const mp = await c.readContract({ address: known.morpho!, abi: MORPHO, functionName: 'idToMarketParams', args: [id as `0x${string}`] }).catch(() => undefined);
        const px = mp ? await c.readContract({ address: mp[2], abi: MORPHO_ORACLE, functionName: 'price' }).catch(() => undefined) : undefined;
        markets.set(id, mp && px !== undefined ? { loan: mp[0], loanDec: await decimals(mp[0]), px: Number(px) / 1e36 } : null);
      }
      const m = markets.get(id);
      const lp = m ? await usdPrice(m.loan) : undefined;
      if (!m || m.px === undefined || lp === undefined) continue;
      const seizedInLoan = Number(a.seizedAssets) * m.px; // in loan-token base units
      value.set(r, ((seizedInLoan - Number(a.repaidAssets)) / 10 ** m.loanDec) * lp);
    } else if (r.venue === 'Compound III (collateral absorbed)') {
      value.set(r, Number(a.usdValue) / 1e8);
    }
  }

  const rows = summarize(records, days, (r) => value.get(r));
  console.log(`\n${chain}, last ${days} days, from chain logs (${new Date().toISOString().slice(0, 10)})`);
  for (const line of formatRows(rows)) console.log(line);
  console.log('\nusd: Aave and Morpho = liquidator bonus before gas; Compound III = collateral absorbed. Today\'s prices, so approximate.');
  console.log('"contracts" > 1 on a venue that should be one contract means forks share the event shape.');
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
