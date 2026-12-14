/**
 * Keep the engine to what the deployed executor actually allows (TODO 15 Dec §5).
 *
 * The registry can list tokens and venues before the owner has registered them on the executor
 * (setTokens / setVenue). Without this gate the engine would simulate routes through them and every
 * simulation would revert with TokenNotAllowed / VenueNotAllowed. With it, registry additions stay
 * inert until the owner's call, and go live on the next restart after it.
 *
 * Only a definite "not allowed" answer drops anything: if the read fails, nothing changes.
 */
import { parseAbi, toFunctionSelector, zeroAddress, type Address, type PublicClient } from 'viem';
import { encodeExecute, FLASH_SOURCE, STRATEGY, VENUE } from '../core/planCodec.js';
import type { ChainProtocols, TokenInfo } from './types.js';

const GATE_ABI = parseAbi([
  'function tokenAllowed(address) view returns (bool)',
  'function venues(address key) view returns ((uint8 kind, uint16 feeBps, bytes32 initCodeHash))',
  'function morpho() view returns (address)',
]);

/** Optional venues the gate may drop (the original venues are deployed with the executor). */
const GATED_VENUES = ['sushiV2', 'sushiV3', 'ramsesV3', 'camelotV2', 'camelotV3'] as const;

export interface GateResult {
  tokens: readonly TokenInfo[];
  protocols: ChainProtocols;
  droppedTokens: string[];
  droppedVenues: string[];
  /** The executor has Morpho Blue support (flash source 5, MORPHO_LIQUIDATION) wired to the registry's Morpho. */
  morpho: boolean;
}

export async function applyExecutorGate(client: PublicClient, executor: Address | undefined, tokens: readonly TokenInfo[], protocols: ChainProtocols): Promise<GateResult> {
  const none: GateResult = { tokens, protocols, droppedTokens: [], droppedVenues: [], morpho: false };
  if (!executor) return none;
  const venueKeys = GATED_VENUES.flatMap((v) => {
    const d = protocols[v];
    if (!d) return [];
    return [{ name: v, key: 'poolDeployer' in d ? (d as { poolDeployer: Address }).poolDeployer : d.factory }];
  });
  let res: { status: string; result?: unknown }[];
  try {
    res = (await client.multicall({
      contracts: [
        ...tokens.map((t) => ({ address: executor, abi: GATE_ABI, functionName: 'tokenAllowed', args: [t.address] })),
        ...venueKeys.map((v) => ({ address: executor, abi: GATE_ABI, functionName: 'venues', args: [v.key] })),
        { address: executor, abi: GATE_ABI, functionName: 'morpho', args: [] },
      ],
      allowFailure: true,
    } as never)) as { status: string; result?: unknown }[];
  } catch {
    return none;
  }
  const keptTokens = tokens.filter((t, i) => !(res[i]?.status === 'success' && res[i]!.result === false));
  const droppedTokens = tokens.filter((t) => !keptTokens.includes(t)).map((t) => t.symbol);
  const p: ChainProtocols = { ...protocols };
  const droppedVenues: string[] = [];
  venueKeys.forEach((v, j) => {
    const r = res[tokens.length + j];
    if (r?.status === 'success' && Number((r.result as { kind: number }).kind) === 0) {
      delete p[v.name];
      droppedVenues.push(v.name);
    }
  });
  // Older executors have no morpho(): the call fails and Morpho stays off.
  const m = res[tokens.length + venueKeys.length];
  const morpho = m?.status === 'success' && !!protocols.morphoBlue && String(m.result).toLowerCase() === protocols.morphoBlue.address.toLowerCase();
  return { tokens: keptTokens, protocols: p, droppedTokens, droppedVenues, morpho };
}

/**
 * Does the deployed executor accept 4-hop TRIANGULAR plans? Executors before the 14 Dec change
 * reject any loop that isn't exactly 3 hops with BadStrategy(); on those, 4-hop routes would only
 * burn simulations. The probe is an eth_call of execute() from the execution wallet with a dummy
 * 4-hop plan: an old executor reverts with BadStrategy() in validation; a new one passes validation
 * and fails later for another reason (nothing is sent either way). Any other failure to ask (RPC
 * down, no wallet) counts as "no", so 4-hop stays off until the next restart.
 */
export async function executorAcceptsFourHop(client: PublicClient, executor: Address | undefined, from: Address | undefined, tokens: readonly TokenInfo[]): Promise<boolean> {
  if (!executor || !from || tokens.length < 4) return false;
  const [a, b, c, d] = tokens.map((t) => t.address) as [Address, Address, Address, Address];
  const hop = (tokenIn: Address, tokenOut: Address) => ({ venue: VENUE.UNIV3, venueKey: zeroAddress, pool: zeroAddress, tokenIn, tokenOut, minOut: 0n, data: '0x' as const });
  const data = encodeExecute(STRATEGY.TRIANGULAR, {
    flashSource: FLASH_SOURCE.NONE,
    flashNative: false,
    flashToken: a,
    flashAmount: 1n,
    minProfit: 1n,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
    hops: [hop(a, b), hop(b, c), hop(c, d), hop(d, a)],
    extra: '0x',
    checks: [],
  });
  const badStrategy = toFunctionSelector('BadStrategy()').toLowerCase();
  try {
    await client.call({ account: from, to: executor, data });
    return true; // can't really succeed, but it wasn't a shape rejection
  } catch (e) {
    const raw = revertData(e);
    if (raw === undefined) return false; // couldn't ask: treat as no
    return !raw.toLowerCase().startsWith(badStrategy);
  }
}

function revertData(e: unknown): string | undefined {
  let cur: unknown = e;
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    const o = cur as { data?: unknown; cause?: unknown };
    if (typeof o.data === 'string' && o.data.startsWith('0x')) return o.data;
    if (o.data && typeof o.data === 'object' && typeof (o.data as { data?: unknown }).data === 'string') return (o.data as { data: string }).data;
    cur = o.cause;
  }
  return undefined;
}
