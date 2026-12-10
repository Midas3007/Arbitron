/**
 * viem client construction. HTTP URLs are wrapped in a fallback transport (first = primary)
 * with automatic ranking disabled: we want deterministic primary-first behaviour, and the
 * watcher (Phase 4) owns latency-based endpoint health.
 */
import { createPublicClient, fallback, http, type Chain, type Hex, type PublicClient } from 'viem';
import { arbitrum, avalanche, base, optimism, polygon } from 'viem/chains';
import type { ChainKey } from '../config/types.js';

export const VIEM_CHAINS: Record<ChainKey, Chain> = { base, arbitrum, polygon, optimism, avalanche };

export function makePublicClient(chain: ChainKey, urls: readonly string[], timeoutMs = 2_500): PublicClient {
  if (urls.length === 0) throw new Error(`no RPC URLs for ${chain}`);
  return createPublicClient({
    chain: VIEM_CHAINS[chain],
    transport: fallback(
      urls.map((u) => http(u, { timeout: timeoutMs, retryCount: 0, batch: false })),
      { rank: false, retryCount: 1 },
    ),
  }) as PublicClient;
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
