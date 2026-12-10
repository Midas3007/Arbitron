/**
 * Chain registry.
 *
 * Base and Arbitrum are `verified`: every address below (and in ./registry) was
 * checked against live chain state by `npm run verify:registry`. Polygon PoS, OP and
 * Avalanche C-Chain are `template`: populated, disabled, and must pass the same
 * verifier before being enabled.
 *
 * Head tracking: on Base use `eth_subscribe('newHeads')` / `logs` and the `latest`
 * block tag. Do NOT use the deprecated Flashblocks `pending` stream.
 */
import { addr, CANONICAL } from './address.js';
import type { ChainConfig, ChainKey } from './types.js';

export const CHAINS = {
  base: {
    key: 'base',
    chainId: 8453,
    name: 'Base',
    enabled: true,
    status: 'verified',
    nativeSymbol: 'ETH',
    wrappedNative: addr('0x4200000000000000000000000000000000000006'),
    blockTimeMs: 200, // measured: 20,000 blocks / 4,000 s
    reorgSafetyDepth: 64, // ~12.8 s of history kept for rollback
    maxHeadAgeMs: 2_000, // 10 missed blocks => stale
    ordering: 'priority-fee',
    l1Fee: { kind: 'opStack', gasPriceOracle: CANONICAL.opGasPriceOracle },
    rpcEnv: { http: 'BASE_HTTP_RPC_URLS', ws: 'BASE_WS_RPC_URL', privateTx: 'BASE_PRIVATE_TX_URL' },
    core: { multicall3: CANONICAL.multicall3, permit2: CANONICAL.permit2 },
    explorer: 'https://basescan.org',
  },

  arbitrum: {
    key: 'arbitrum',
    chainId: 42161,
    name: 'Arbitrum One',
    enabled: true,
    status: 'verified',
    nativeSymbol: 'ETH',
    wrappedNative: addr('0x82aF49447D8a07e3bd95BD0d56f35241523fBab1'),
    blockTimeMs: 250, // target 250 ms; measured average ~290 ms (blocks are skipped when idle)
    reorgSafetyDepth: 64,
    maxHeadAgeMs: 3_000,
    ordering: 'fcfs-timeboost',
    l1Fee: {
      kind: 'arbitrum',
      arbGasInfo: CANONICAL.arbGasInfo,
      nodeInterface: CANONICAL.arbNodeInterface,
    },
    rpcEnv: {
      http: 'ARBITRUM_HTTP_RPC_URLS',
      ws: 'ARBITRUM_WS_RPC_URL',
      privateTx: 'ARBITRUM_PRIVATE_TX_URL',
    },
    core: { multicall3: CANONICAL.multicall3, permit2: CANONICAL.permit2 },
    explorer: 'https://arbiscan.io',
  },

  // ------------------------------- templates -------------------------------

  polygon: {
    key: 'polygon',
    chainId: 137,
    name: 'Polygon PoS',
    enabled: false,
    status: 'template',
    nativeSymbol: 'POL',
    wrappedNative: addr('0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270'), // WPOL
    blockTimeMs: 2_000,
    reorgSafetyDepth: 128, // public mempool chain, deeper reorgs historically
    maxHeadAgeMs: 10_000,
    ordering: 'public-mempool',
    l1Fee: { kind: 'none' },
    rpcEnv: { http: 'POLYGON_HTTP_RPC_URLS', ws: 'POLYGON_WS_RPC_URL', privateTx: 'POLYGON_PRIVATE_TX_URL' },
    core: { multicall3: CANONICAL.multicall3, permit2: CANONICAL.permit2 },
    explorer: 'https://polygonscan.com',
  },

  optimism: {
    key: 'optimism',
    chainId: 10,
    name: 'OP Mainnet',
    enabled: false,
    status: 'template',
    nativeSymbol: 'ETH',
    wrappedNative: addr('0x4200000000000000000000000000000000000006'),
    blockTimeMs: 2_000,
    reorgSafetyDepth: 64,
    maxHeadAgeMs: 10_000,
    ordering: 'priority-fee',
    l1Fee: { kind: 'opStack', gasPriceOracle: CANONICAL.opGasPriceOracle },
    rpcEnv: { http: 'OPTIMISM_HTTP_RPC_URLS', ws: 'OPTIMISM_WS_RPC_URL', privateTx: 'OPTIMISM_PRIVATE_TX_URL' },
    core: { multicall3: CANONICAL.multicall3, permit2: CANONICAL.permit2 },
    explorer: 'https://optimistic.etherscan.io',
  },

  avalanche: {
    key: 'avalanche',
    chainId: 43114,
    name: 'Avalanche C-Chain',
    enabled: false,
    status: 'template',
    nativeSymbol: 'AVAX',
    wrappedNative: addr('0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7'), // WAVAX
    blockTimeMs: 2_000,
    reorgSafetyDepth: 32, // Snowman has fast finality; keep a small buffer
    maxHeadAgeMs: 10_000,
    ordering: 'public-mempool',
    l1Fee: { kind: 'none' },
    rpcEnv: { http: 'AVALANCHE_HTTP_RPC_URLS', ws: 'AVALANCHE_WS_RPC_URL', privateTx: 'AVALANCHE_PRIVATE_TX_URL' },
    core: { multicall3: CANONICAL.multicall3, permit2: CANONICAL.permit2 },
    explorer: 'https://snowtrace.io',
  },
} as const satisfies Record<ChainKey, ChainConfig>;

export const CHAIN_KEYS = Object.keys(CHAINS) as ChainKey[];

export function getChain(key: ChainKey): ChainConfig {
  return CHAINS[key];
}

export function getChainById(chainId: number): ChainConfig {
  const chain = Object.values(CHAINS).find((c) => c.chainId === chainId);
  if (!chain) throw new Error(`Unknown chainId ${chainId}`);
  return chain;
}

export function enabledChains(): ChainConfig[] {
  return Object.values(CHAINS).filter((c) => c.enabled);
}
