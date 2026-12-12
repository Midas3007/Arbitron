/**
 * Read-only liquidation counter for TODO §3 (other lending venues) and §7 (re-measure Base
 * liquidations from a second source). It asks the chain itself for every liquidation event shape
 * below, chain-wide (no address list), and counts per venue: liquidations, per day, distinct
 * liquidators and how much the top 3 took. Dollar figures where the event or an oracle allows.
 *
 * Event shapes are copied from each protocol's own source (12 Dec):
 *   Aave V3      Pool LiquidationCall                       (aave-v3-core IPool)
 *   Morpho Blue  Liquidate                                  (morpho-blue EventsLib)
 *   Compound III AbsorbDebt / AbsorbCollateral / BuyCollateral (comet CometMainInterface)
 *   Compound v2  LiquidateBorrow (Moonwell and other forks)  (moonwell-contracts-v2 MTokenInterfaces)
 *   Euler v2     Liquidate                                  (euler-vault-kit Events)
 *   Fluid        vault LogLiquidate                         (fluid-contracts-public vaultT1 events)
 *   Dolomite     LogLiquidate                               (dolomite-margin Events)
 *   Silo v1      Liquidate; Silo v2 LiquidationCall          (silo-core-v1 IBaseSilo, silo-contracts-v2 IPartialLiquidation)
 *
 * A shape can also be emitted by an unrelated fork. Aave and Morpho are therefore split by the
 * known contract address; Compound v2 is grouped by each market's comptroller(); the rest report
 * how many distinct contracts emitted, so a stray fork is visible.
 */
import { decodeEventLog, parseAbi, toEventSelector, type Address, type Hex } from 'viem';

export const LENDING_EVENTS = parseAbi([
  'event LiquidationCall(address indexed collateralAsset, address indexed debtAsset, address indexed user, uint256 debtToCover, uint256 liquidatedCollateralAmount, address liquidator, bool receiveAToken)',
  'event Liquidate(bytes32 indexed id, address indexed caller, address indexed borrower, uint256 repaidAssets, uint256 repaidShares, uint256 seizedAssets, uint256 badDebtAssets, uint256 badDebtShares)',
  'event AbsorbDebt(address indexed absorber, address indexed borrower, uint256 basePaidOut, uint256 usdValue)',
  'event AbsorbCollateral(address indexed absorber, address indexed borrower, address indexed asset, uint256 collateralAbsorbed, uint256 usdValue)',
  'event BuyCollateral(address indexed buyer, address indexed asset, uint256 baseAmount, uint256 collateralAmount)',
  'event LiquidateBorrow(address liquidator, address borrower, uint256 repayAmount, address mTokenCollateral, uint256 seizeTokens)',
  'event Liquidate(address indexed liquidator, address indexed violator, address collateral, uint256 repayAssets, uint256 yieldBalance)',
  'event LogLiquidate(address liquidator_, uint256 colAmt_, uint256 debtAmt_, address to_)',
  'event LogLiquidate(address indexed solidAccountOwner, uint256 solidAccountNumber, address indexed liquidAccountOwner, uint256 liquidAccountNumber, uint256 heldMarket, uint256 owedMarket, ((bool,uint256),(bool,uint128)) solidHeldUpdate, ((bool,uint256),(bool,uint128)) solidOwedUpdate, ((bool,uint256),(bool,uint128)) liquidHeldUpdate, ((bool,uint256),(bool,uint128)) liquidOwedUpdate)',
  'event Liquidate(address indexed asset, address indexed user, uint256 shareAmountRepaid, uint256 seizedCollateral)',
  'event LiquidationCall(address indexed liquidator, address indexed silo, address indexed borrower, uint256 repayDebtAssets, uint256 withdrawCollateral, bool receiveSToken)',
]);

export const LENDING_TOPICS: Hex[] = LENDING_EVENTS.map((e) => toEventSelector(e));

/** The label per topic0, in LENDING_EVENTS order. */
const LABELS = [
  'Aave V3',
  'Morpho Blue',
  'Compound III (absorb)',
  'Compound III (collateral absorbed)',
  'Compound III (collateral bought)',
  'Compound v2 forks',
  'Euler v2',
  'Fluid',
  'Dolomite',
  'Silo v1',
  'Silo v2',
] as const;
const LABEL_BY_TOPIC = new Map<string, string>(LENDING_TOPICS.map((t, i) => [t.toLowerCase(), LABELS[i]!]));

export interface KnownAddresses {
  aavePool?: Address;
  morpho?: Address;
}

export interface LiqRecord {
  venue: string;
  emitter: Address;
  liquidator?: Address;
  block: bigint;
  /** Raw decoded args, for valuation by the caller. */
  args: Record<string, unknown>;
}

/** Decodes one log into a record, or null when it isn't a lending event we know. */
export interface RawLog {
  address: Address;
  topics: readonly Hex[];
  data: Hex;
  blockNumber?: bigint | null;
}

export function classifyLog(log: RawLog, known: KnownAddresses = {}): LiqRecord | null {
  const t0 = log.topics[0]?.toLowerCase();
  if (!t0) return null;
  let venue = LABEL_BY_TOPIC.get(t0);
  if (!venue) return null;
  let decoded: { eventName: string; args: Record<string, unknown> };
  try {
    decoded = decodeEventLog({ abi: LENDING_EVENTS, topics: log.topics as [Hex, ...Hex[]], data: log.data, strict: true }) as never;
  } catch {
    return null;
  }
  const a = decoded.args;
  const same = (x?: Address) => !!x && x.toLowerCase() === log.address.toLowerCase();
  if (venue === 'Aave V3' && !same(known.aavePool)) venue = 'Aave V3 forks';
  if (venue === 'Morpho Blue' && !same(known.morpho)) venue = 'Morpho Blue forks';
  const liquidator = (a.liquidator ?? a.caller ?? a.absorber ?? a.buyer ?? a.liquidator_ ?? a.solidAccountOwner) as Address | undefined;
  return { venue, emitter: log.address, liquidator, block: log.blockNumber ?? 0n, args: a };
}

export interface VenueRow {
  venue: string;
  count: number;
  perDay: number;
  emitters: number;
  liquidators: number;
  /** Share of events by the 3 busiest liquidators, 0..1; undefined when the event names none. */
  top3Share?: number;
  usd?: number;
}

export function summarize(records: readonly LiqRecord[], days: number, usdOf: (r: LiqRecord) => number | undefined = () => undefined): VenueRow[] {
  const by = new Map<string, LiqRecord[]>();
  for (const r of records) by.set(r.venue, [...(by.get(r.venue) ?? []), r]);
  const rows: VenueRow[] = [];
  for (const [venue, rs] of by) {
    const liq = new Map<string, number>();
    for (const r of rs) if (r.liquidator) liq.set(r.liquidator.toLowerCase(), (liq.get(r.liquidator.toLowerCase()) ?? 0) + 1);
    const named = [...liq.values()].reduce((s, n) => s + n, 0);
    const top3 = [...liq.values()].sort((x, y) => y - x).slice(0, 3).reduce((s, n) => s + n, 0);
    let usd: number | undefined;
    for (const r of rs) {
      const v = usdOf(r);
      if (v !== undefined && Number.isFinite(v)) usd = (usd ?? 0) + v;
    }
    rows.push({
      venue,
      count: rs.length,
      perDay: rs.length / Math.max(days, 1e-9),
      emitters: new Set(rs.map((r) => r.emitter.toLowerCase())).size,
      liquidators: liq.size,
      top3Share: named ? top3 / named : undefined,
      usd,
    });
  }
  return rows.sort((x, y) => y.count - x.count);
}

export function formatRows(rows: readonly VenueRow[]): string[] {
  const out = ['venue                                count   /day  contracts  liquidators  top3   usd'];
  for (const r of rows) {
    out.push(
      `${r.venue.padEnd(36)} ${String(r.count).padStart(6)} ${r.perDay.toFixed(1).padStart(6)} ${String(r.emitters).padStart(10)} ${String(r.liquidators).padStart(12)}  ${r.top3Share === undefined ? '  -  ' : `${(r.top3Share * 100).toFixed(0).padStart(3)}%`}  ${r.usd === undefined ? '-' : `$${Math.round(r.usd).toLocaleString('en-US')}`}`,
    );
  }
  return out;
}
