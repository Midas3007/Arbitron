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
import { parseAbi, type Address, type PublicClient } from 'viem';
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
