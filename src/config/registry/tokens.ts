/**
 * Token allowlist registry.
 *
 * Policy: a token that is not listed here is DENIED by default — by the engine (no
 * graph node), by the signer daemon (calldata referencing it is refused) and by the
 * on-chain executor (its allowlist is seeded from this file at deploy time).
 *
 * Only standard-transfer tokens are allowed. Fee-on-transfer, rebasing and honeypot
 * tokens cannot be expressed in `TokenInfo` and belong in `DENYLIST`, which exists so
 * that a known-bad token cannot be re-added by mistake.
 *
 * Note on yield tokens: on L2s, `sUSDe`, `wstETH`, `weETH`, `sUSDS` etc. are *bridged*
 * ERC-20s. They are NOT ERC-4626 vaults on these chains (they have no asset()/redeem());
 * they trade on DEXes only. Executable ERC-4626 venues are listed in ./venues.ts.
 */
import type { Address } from 'viem';
import { addr } from '../address.js';
import type { ChainKey, DeniedToken, TokenInfo } from '../types.js';

const CIRCLE_USDC = ['blocklist', 'pausable', 'upgradeable'] as const;
const TETHER = ['blocklist', 'pausable', 'upgradeable', 'approve-zero-first'] as const;

export const TOKENS = {
  base: [
    { symbol: 'WETH', address: addr('0x4200000000000000000000000000000000000006'), decimals: 18, class: 'wrapped-native', hub: true, quirks: [], maxTradeUsd: 250_000 },
    { symbol: 'USDC', address: addr('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), decimals: 6, class: 'stable', hub: true, quirks: CIRCLE_USDC, maxTradeUsd: 250_000 },
    { symbol: 'USDT', address: addr('0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2'), decimals: 6, class: 'stable', hub: true, quirks: ['bridged'], maxTradeUsd: 100_000, notes: 'OP-standard-bridged Tether; thinner liquidity than USDC on Base.' },
    { symbol: 'USDbC', address: addr('0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA'), decimals: 6, class: 'stable', quirks: ['bridged'], maxTradeUsd: 50_000, notes: 'Legacy bridged USDC.' },
    { symbol: 'DAI', address: addr('0x50c5725949A6F0c72E6C4a641F24049A917DB0Cb'), decimals: 18, class: 'stable', quirks: ['bridged'], maxTradeUsd: 50_000 },
    { symbol: 'USDe', address: addr('0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34'), decimals: 18, class: 'stable', quirks: ['bridged', 'upgradeable'], maxTradeUsd: 50_000 },
    { symbol: 'sUSDe', address: addr('0x211Cc4DD073734dA055fbF44a2b4667d5E5fE5d2'), decimals: 18, class: 'yield-bridged', quirks: ['bridged', 'upgradeable'], maxTradeUsd: 50_000, notes: 'LayerZero OFT; not redeemable on Base.' },
    { symbol: 'cbBTC', address: addr('0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf'), decimals: 8, class: 'major', quirks: ['upgradeable', 'blocklist', 'pausable'], maxTradeUsd: 150_000 },
    { symbol: 'cbETH', address: addr('0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22'), decimals: 18, class: 'lst', quirks: ['upgradeable'], maxTradeUsd: 100_000 },
    { symbol: 'wstETH', address: addr('0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 100_000 },
    { symbol: 'weETH', address: addr('0x04C0599Ae5A44757c0af6F9eC3b93da8976c150A'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 50_000 },
    { symbol: 'AERO', address: addr('0x940181a94A35A4569E4529A3CDfB74e38FD98631'), decimals: 18, class: 'governance', quirks: [], maxTradeUsd: 25_000 },
    { symbol: 'cNGN', address: addr('0x46C85152bFe9f96829aA94755D9f915F9B10EF5F'), decimals: 6, class: 'stable', quirks: ['blocklist', 'pausable', 'upgradeable'], maxTradeUsd: 5_000 },
    { symbol: 'ZARP', address: addr('0xb755506531786C8aC63B756BaB1ac387bACB0C04'), decimals: 18, class: 'stable', quirks: ['blocklist', 'pausable', 'upgradeable'], maxTradeUsd: 5_000 },
    { symbol: 'EURC', address: addr('0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42'), decimals: 6, class: 'stable', quirks: ['blocklist', 'pausable', 'upgradeable'], maxTradeUsd: 50_000 },
  ],

  arbitrum: [
    { symbol: 'WETH', address: addr('0x82aF49447D8a07e3bd95BD0d56f35241523fBab1'), decimals: 18, class: 'wrapped-native', hub: true, quirks: [], maxTradeUsd: 250_000 },
    { symbol: 'USDC', address: addr('0xaf88d065e77c8cC2239327C5EDb3A432268e5831'), decimals: 6, class: 'stable', hub: true, quirks: CIRCLE_USDC, maxTradeUsd: 250_000 },
    { symbol: 'USDT0', address: addr('0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9'), decimals: 6, class: 'stable', hub: true, quirks: TETHER, maxTradeUsd: 250_000, notes: 'On-chain symbol is "USD₮0".' },
    { symbol: 'USDC.e', onchainSymbol: 'USDC', address: addr('0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8'), decimals: 6, class: 'stable', quirks: ['bridged', 'upgradeable'], maxTradeUsd: 100_000 },
    { symbol: 'DAI', address: addr('0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1'), decimals: 18, class: 'stable', quirks: ['bridged'], maxTradeUsd: 50_000 },
    { symbol: 'USDe', address: addr('0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34'), decimals: 18, class: 'stable', quirks: ['bridged', 'upgradeable'], maxTradeUsd: 50_000 },
    { symbol: 'sUSDe', address: addr('0x211Cc4DD073734dA055fbF44a2b4667d5E5fE5d2'), decimals: 18, class: 'yield-bridged', quirks: ['bridged', 'upgradeable'], maxTradeUsd: 50_000, notes: 'LayerZero OFT; not redeemable on Arbitrum.' },
    { symbol: 'WBTC', address: addr('0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f'), decimals: 8, class: 'major', quirks: ['bridged'], maxTradeUsd: 150_000 },
    { symbol: 'wstETH', address: addr('0x5979D7b546E38E414F7E9822514be443A4800529'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 100_000 },
    { symbol: 'weETH', address: addr('0x35751007a407ca6FEFfE80b3cB397736D2cf4dbe'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 50_000 },
    { symbol: 'ARB', address: addr('0x912CE59144191C1204E64559FE8253a0e49E6548'), decimals: 18, class: 'governance', quirks: [], maxTradeUsd: 50_000 },
    // Added 13 Dec from the candidates (check:candidates PASS): Aave reserves with liquidations we couldn't take.
    // Traded only once the executor allows them (owner setTokens); until then the startup gate leaves them out.
    { symbol: 'LINK', address: addr('0xf97f4df75117a78c1A5a0DBb814Af92458539FB4'), decimals: 18, class: 'governance', quirks: ['bridged'], maxTradeUsd: 50_000 },
    { symbol: 'GHO', address: addr('0x7dfF72693f6A4149b17e7C6314655f6A9F7c8B33'), decimals: 18, class: 'stable', quirks: ['bridged', 'upgradeable'], maxTradeUsd: 25_000, notes: 'Thin on Arbitrum: one ~$35k Uniswap V3 pool vs USDC.' },
    { symbol: 'AAVE', address: addr('0xba5DdD1f9d7F570dc94a51479a000E3BCE967196'), decimals: 18, class: 'governance', quirks: ['bridged'], maxTradeUsd: 25_000 },
    { symbol: 'rETH', address: addr('0xEC70Dcb4A1EFa46b8F2D97C310C9c4790ba5ffA8'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 50_000 },
    { symbol: 'GMX', address: addr('0xfc5A1A6EB076a2C7aD06eD22C90d7E710E35ad0a'), decimals: 18, class: 'governance', quirks: [], maxTradeUsd: 15_000 },
    { symbol: 'PENDLE', address: addr('0x0c880f6761F1af8d9Aa9C466984b80DAb9a8c9e8'), decimals: 18, class: 'governance', quirks: ['bridged'], maxTradeUsd: 15_000 },
    { symbol: 'UNI', address: addr('0xFa7F8980b0f1E64A2062791cc3b0871572f1F7f0'), decimals: 18, class: 'governance', quirks: ['bridged'], maxTradeUsd: 15_000 },
    { symbol: 'MXNB', address: addr('0xF197FFC28c23E0309B5559e7a166f2c6164C80aA'), decimals: 6, class: 'stable', quirks: ['blocklist', 'pausable', 'upgradeable'], maxTradeUsd: 5_000 },
    // BTC look-alikes and EVA, 5 pools each on supported venues (CoinGecko onchain + a dry-run
    // universe, 14 Dec 2026); transfers checked on chain (plain, no fee). $5,000 cap each.
    { symbol: 'cbBTC', address: addr('0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf'), decimals: 8, class: 'major', quirks: ['upgradeable', 'blocklist'], maxTradeUsd: 5_000, notes: 'BTC look-alike: 11 cbBTC/WBTC pools (Uniswap V3 $1.2M, V4, Pancake)' },
    { symbol: 'EVA', address: addr('0x45D9831d8751B2325f3DBf48db748723726e1C8c'), decimals: 18, class: 'governance', quirks: [], maxTradeUsd: 5_000, notes: 'EVA/WBTC on Uniswap V3 ($2.9M, $103k), Pancake V3 ($775k), V4' },
    { symbol: 'tBTC', address: addr('0x6c84a8f1c29108F47a79964b5Fe888D4f4D0dE40'), decimals: 18, class: 'major', quirks: ['bridged'], maxTradeUsd: 5_000, notes: 'BTC look-alike vs WBTC' },
  ],

  // ------------------------------- templates -------------------------------

  polygon: [
    { symbol: 'WPOL', address: addr('0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270'), decimals: 18, class: 'wrapped-native', quirks: [], maxTradeUsd: 50_000 },
    { symbol: 'WETH', address: addr('0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619'), decimals: 18, class: 'major', hub: true, quirks: ['bridged'], maxTradeUsd: 100_000 },
    { symbol: 'USDC', address: addr('0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359'), decimals: 6, class: 'stable', hub: true, quirks: CIRCLE_USDC, maxTradeUsd: 100_000 },
    { symbol: 'USDT0', address: addr('0xc2132D05D31c914a87C6611C10748AEb04B58e8F'), decimals: 6, class: 'stable', hub: true, quirks: TETHER, maxTradeUsd: 100_000 },
    { symbol: 'USDC.e', onchainSymbol: 'USDC', address: addr('0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174'), decimals: 6, class: 'stable', quirks: ['bridged', 'upgradeable'], maxTradeUsd: 50_000 },
    { symbol: 'DAI', address: addr('0x8f3Cf7ad23Cd3CaDbD9735AFf958023239c6A063'), decimals: 18, class: 'stable', quirks: ['bridged'], maxTradeUsd: 50_000 },
    { symbol: 'WBTC', address: addr('0x1BFD67037B42Cf73acF2047067bd4F2C47D9BfD6'), decimals: 8, class: 'major', quirks: ['bridged'], maxTradeUsd: 50_000 },
  ],

  optimism: [
    { symbol: 'WETH', address: addr('0x4200000000000000000000000000000000000006'), decimals: 18, class: 'wrapped-native', hub: true, quirks: [], maxTradeUsd: 100_000 },
    { symbol: 'USDC', address: addr('0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85'), decimals: 6, class: 'stable', hub: true, quirks: CIRCLE_USDC, maxTradeUsd: 100_000 },
    { symbol: 'USDT', address: addr('0x94b008aA00579c1307B0EF2c499aD98a8ce58e58'), decimals: 6, class: 'stable', hub: true, quirks: ['bridged'], maxTradeUsd: 50_000 },
    { symbol: 'USDC.e', onchainSymbol: 'USDC', address: addr('0x7F5c764cBc14f9669B88837ca1490cCa17c31607'), decimals: 6, class: 'stable', quirks: ['bridged'], maxTradeUsd: 50_000 },
    { symbol: 'DAI', address: addr('0xDA10009cBd5D07dd0CeCc66161FC93D7c9000da1'), decimals: 18, class: 'stable', quirks: ['bridged'], maxTradeUsd: 50_000 },
    { symbol: 'wstETH', address: addr('0x1F32b1c2345538c0c6f582fCB022739c4A194Ebb'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 50_000 },
    { symbol: 'OP', address: addr('0x4200000000000000000000000000000000000042'), decimals: 18, class: 'governance', quirks: [], maxTradeUsd: 25_000 },
  ],

  avalanche: [
    { symbol: 'WAVAX', address: addr('0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7'), decimals: 18, class: 'wrapped-native', hub: true, quirks: [], maxTradeUsd: 100_000 },
    { symbol: 'USDC', address: addr('0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E'), decimals: 6, class: 'stable', hub: true, quirks: CIRCLE_USDC, maxTradeUsd: 100_000 },
    { symbol: 'USDt', address: addr('0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7'), decimals: 6, class: 'stable', hub: true, quirks: TETHER, maxTradeUsd: 100_000 },
    { symbol: 'WETH.e', address: addr('0x49D5c2BdFfac6CE2BFdB6640F4F80f226bc10bAB'), decimals: 18, class: 'major', quirks: ['bridged'], maxTradeUsd: 50_000 },
    { symbol: 'BTC.b', address: addr('0x152b9d0FdC40C096757F570A51E494bd4b943E50'), decimals: 8, class: 'major', quirks: ['bridged'], maxTradeUsd: 50_000 },
  ],
} as const satisfies Record<ChainKey, readonly TokenInfo[]>;

/**
 * Explicitly denied tokens. Anything not in TOKENS is already denied; entries here
 * additionally block re-adding a token known to be fee-on-transfer, rebasing or
 * malicious. `test/config/registry.test.ts` asserts TOKENS ∩ DENYLIST = ∅.
 */
export const DENYLIST: Record<ChainKey, readonly DeniedToken[]> = {
  base: [],
  arbitrum: [],
  polygon: [],
  optimism: [],
  avalanche: [],
};

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

const lc = (a: Address) => a.toLowerCase();

const tokenIndex = new Map<ChainKey, Map<string, TokenInfo>>();
for (const [chain, list] of Object.entries(TOKENS) as [ChainKey, readonly TokenInfo[]][]) {
  tokenIndex.set(chain, new Map(list.map((t) => [lc(t.address), t])));
}

export function getToken(chain: ChainKey, address: Address): TokenInfo | undefined {
  return tokenIndex.get(chain)?.get(lc(address));
}

export function requireToken(chain: ChainKey, address: Address): TokenInfo {
  const t = getToken(chain, address);
  if (!t) throw new Error(`Token ${address} is not allowlisted on ${chain}`);
  return t;
}

export function tokenBySymbol(chain: ChainKey, symbol: string): TokenInfo {
  const t = (TOKENS[chain] as readonly TokenInfo[]).find((x) => x.symbol === symbol);
  if (!t) throw new Error(`No token ${symbol} on ${chain}`);
  return t;
}

export function hubTokens(chain: ChainKey): TokenInfo[] {
  return (TOKENS[chain] as readonly TokenInfo[]).filter((t) => t.hub);
}

export function isDenied(chain: ChainKey, address: Address): boolean {
  return DENYLIST[chain].some((d) => lc(d.address) === lc(address));
}
