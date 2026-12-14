/**
 * viem client construction. HTTP URLs are wrapped in a fallback transport (first = primary)
 * with automatic ranking disabled: we want deterministic primary-first behaviour, and the
 * watcher (Phase 4) owns latency-based endpoint health.
 */
import { createPublicClient, fallback, http, type Chain, type Hex, type PublicClient } from 'viem';
import { arbitrum, avalanche, base, optimism, polygon } from 'viem/chains';
import type { ChainKey } from '../config/types.js';

export const VIEM_CHAINS: Record<ChainKey, Chain> = { base, arbitrum, polygon, optimism, avalanche };

/** Official free sequencer HTTP RPC endpoints that accept eth_sendRawTransaction directly. */
export const SEQUENCER_TX_URLS: Partial<Record<ChainKey, string>> = {
  arbitrum: 'https://arb1.arbitrum.io/rpc',
  base: 'https://mainnet.base.org',
  optimism: 'https://mainnet.optimism.io',
};

/** Deduplicates user HTTP RPCs and appends the chain's official free sequencer RPC for tx fan-out. */
export function mergeTxUrls(chain: ChainKey, urls: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (u: string | undefined) => {
    if (!u) return;
    const key = u.replace(/\/+$/, '').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(u);
  };
  for (const u of urls) add(u);
  add(SEQUENCER_TX_URLS[chain]);
  return out;
}

export function makePublicClient(
  chain: ChainKey,
  urls: readonly string[],
  timeoutMs = 2_500,
  opts?: { rank?: boolean },
): PublicClient {
  if (urls.length === 0) throw new Error(`no RPC URLs for ${chain}`);
  const rank =
    opts?.rank && urls.length > 1
      ? { interval: 15_000, sampleCount: 5, timeout: Math.min(timeoutMs, 1_500) }
      : false;
  return createPublicClient({
    chain: VIEM_CHAINS[chain],
    transport: fallback(
      urls.map((u) => http(u, { timeout: timeoutMs, retryCount: 0, batch: false })),
      { rank, retryCount: 1 },
    ),
  }) as PublicClient;
}

/**
 * Background client for reconcile, race meter, price/flash refreshes, and liquidation scans.
 * Rotates secondary free RPCs ahead of the primary so background traffic does not trip rate
 * limits on the latency-critical trading endpoint.
 */
export function makeBackgroundClient(chain: ChainKey, urls: readonly string[], timeoutMs = 8_000): PublicClient {
  if (urls.length === 0) throw new Error(`no RPC URLs for ${chain}`);
  const rotated = urls.length > 1 ? [...urls.slice(1), urls[0]!] : [...urls];
  return makePublicClient(chain, rotated, timeoutMs, { rank: false });
}

/** Raw eth_sendRawTransaction against one URL (used for private endpoints and fan-out). */
export async function sendRawTransaction(url: string, rawTx: Hex, timeoutMs = 2_500): Promise<Hex> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [rawTx] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = (await res.json()) as { result?: Hex; error?: { message?: string } };
  if (body.error) throw new Error(body.error.message ?? 'eth_sendRawTransaction failed');
  if (!body.result) throw new Error(`eth_sendRawTransaction: empty result (HTTP ${res.status})`);
  return body.result;
}
