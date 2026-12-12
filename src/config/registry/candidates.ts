/**
 * Token candidates (TODO 15 Dec §5): NOT traded. They move into TOKENS (tokens.ts) only after
 *   1. `npm run check:candidates` passes them on chain (plain transfer, no fee, deep enough pools),
 *   2. the owner calls setTokens([...], true) on the executor (scripts/owner-calls.ts prints it),
 *   3. the engine restarts (the executor gate in src/config/executorGate.ts then lets them in).
 *
 * Addresses and decimals: bgd-labs/aave-address-book (src/AaveV3Arbitrum.sol, src/AaveV3Base.sol,
 * fetched 12 Dec 2026), the Aave reserves' UNDERLYING constants. Every candidate is an Aave reserve,
 * so the Aave oracle prices it and liquidations of it become possible once listed.
 * Non-Aave candidates (GMX, PENDLE, UNI, LDO, GRAIL on Arbitrum; VIRTUAL on Base), added 12 Dec at the
 * owner's ask: addresses from the npm package @uniswap/default-token-list 23.0.0 (GRAIL: CoinGecko's
 * explorer link for "camelot-token"). No Aave oracle: the engine prices them from their deepest pool.
 * Left out: everything the TODO marks "not recommended".
 */
import { addr } from '../address.js';
import type { TokenInfo } from '../types.js';

export interface Candidate extends TokenInfo {
  /** Why it's worth adding (TODO §5). */
  why: string;
}

export const CANDIDATE_TOKENS: Record<'arbitrum' | 'base', readonly Candidate[]> = {
  arbitrum: [
    { symbol: 'LINK', address: addr('0xf97f4df75117a78c1A5a0DBb814Af92458539FB4'), decimals: 18, class: 'governance', quirks: ['bridged'], maxTradeUsd: 50_000, why: 'Aave reserve with liquidations; deep Uniswap pools' },
    { symbol: 'GHO', address: addr('0x7dfF72693f6A4149b17e7C6314655f6A9F7c8B33'), decimals: 18, class: 'stable', quirks: ['bridged'], maxTradeUsd: 50_000, why: 'Aave stablecoin; debt in liquidations' },
    { symbol: 'AAVE', address: addr('0xba5DdD1f9d7F570dc94a51479a000E3BCE967196'), decimals: 18, class: 'governance', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'Aave reserve with liquidations; most-missed token in the 12 Dec arbitrage count' },
    { symbol: 'rETH', address: addr('0xEC70Dcb4A1EFa46b8F2D97C310C9c4790ba5ffA8'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 50_000, why: 'ETH look-alike that drifts from WETH' },
    { symbol: 'ezETH', address: addr('0x2416092f143378750bb29b79eD961ab195CcEea5'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'ETH look-alike (restaking)' },
    { symbol: 'rsETH', address: addr('0x4186BFC76E2E237523CBC30FD220FE055156b41F'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'ETH look-alike (restaking)' },
    { symbol: 'tBTC', address: addr('0x6c84a8f1c29108F47a79964b5Fe888D4f4D0dE40'), decimals: 18, class: 'major', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'BTC look-alike vs WBTC' },
    { symbol: 'GMX', address: addr('0xfc5A1A6EB076a2C7aD06eD22C90d7E710E35ad0a'), decimals: 18, class: 'governance', quirks: [], maxTradeUsd: 15_000, why: 'Active native token; used by rival bots in the 12 Dec count' },
    { symbol: 'PENDLE', address: addr('0x0c880f6761F1af8d9Aa9C466984b80DAb9a8c9e8'), decimals: 18, class: 'governance', quirks: ['bridged'], maxTradeUsd: 15_000, why: 'Used by rival bots in the 12 Dec count' },
    { symbol: 'UNI', address: addr('0xFa7F8980b0f1E64A2062791cc3b0871572f1F7f0'), decimals: 18, class: 'governance', quirks: ['bridged'], maxTradeUsd: 15_000, why: 'Used by rival bots in the 12 Dec count' },
    { symbol: 'LDO', address: addr('0x13Ad51ed4F1B7e9Dc168d8a00cB3f4dDD85EfA60'), decimals: 18, class: 'governance', quirks: ['bridged'], maxTradeUsd: 15_000, why: 'Used by rival bots in the 12 Dec count' },
    { symbol: 'GRAIL', address: addr('0x3d9907F9a368ad0a51Be60f7Da3b97cf940982D8'), decimals: 18, class: 'governance', quirks: [], maxTradeUsd: 10_000, why: "Camelot's token; deepest on Camelot pools; used by rival bots" },
  ],
  base: [
    { symbol: 'EURC', address: addr('0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42'), decimals: 6, class: 'stable', quirks: ['blocklist', 'pausable', 'upgradeable'], maxTradeUsd: 50_000, why: 'Euro stablecoin vs USDC: a real FX price, so gaps open' },
    { symbol: 'LBTC', address: addr('0xecAc9C5F704e954931349Da37F60E39f515c11c1'), decimals: 8, class: 'major', quirks: ['upgradeable'], maxTradeUsd: 25_000, why: 'BTC look-alike vs cbBTC' },
    { symbol: 'tBTC', address: addr('0x236aa50979D5f3De3Bd1Eeb40E81137F22ab794b'), decimals: 18, class: 'major', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'BTC look-alike vs cbBTC' },
    { symbol: 'wrsETH', address: addr('0xEDfa23602D0EC14714057867A78d01e94176BEA0'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'ETH look-alike (restaking)' },
    { symbol: 'ezETH', address: addr('0x2416092f143378750bb29b79eD961ab195CcEea5'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'ETH look-alike (restaking)' },
    { symbol: 'GHO', address: addr('0x6Bb7a212910682DCFdbd5BCBb3e28FB4E8da10Ee'), decimals: 18, class: 'stable', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'Aave stablecoin' },
    { symbol: 'AAVE', address: addr('0x63706e401c06ac8513145b7687A14804d17f814b'), decimals: 18, class: 'governance', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'Aave reserve' },
    { symbol: 'VIRTUAL', address: addr('0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b'), decimals: 18, class: 'governance', quirks: [], maxTradeUsd: 15_000, why: 'Base-native token with deep Aerodrome/Uniswap pools' },
  ],
};
