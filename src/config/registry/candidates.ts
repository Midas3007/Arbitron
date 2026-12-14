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
    { symbol: 'EURe', address: addr('0x0c06cCF38114ddfc35e07427B9424adcca9F44F8'), decimals: 18, class: 'stable', quirks: ['blocklist', 'upgradeable'], maxTradeUsd: 5_000, why: 'Euro (Monerium): EURe/USDC 0.05% Uniswap pool' },
    { symbol: 'ezETH', address: addr('0x2416092f143378750bb29b79eD961ab195CcEea5'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'ETH look-alike (restaking)' },
    { symbol: 'rsETH', address: addr('0x4186BFC76E2E237523CBC30FD220FE055156b41F'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'ETH look-alike (restaking)' },
    { symbol: 'LDO', address: addr('0x13Ad51ed4F1B7e9Dc168d8a00cB3f4dDD85EfA60'), decimals: 18, class: 'governance', quirks: ['bridged'], maxTradeUsd: 15_000, why: 'Used by rival bots in the 12 Dec count' },
    { symbol: 'GRAIL', address: addr('0x3d9907F9a368ad0a51Be60f7Da3b97cf940982D8'), decimals: 18, class: 'governance', quirks: [], maxTradeUsd: 10_000, why: "Camelot's token; deepest on Camelot pools; used by rival bots" },
    { symbol: 'GNS', address: addr('0x18c11FD286C5EC11c3b683Caa813B77f5163A122'), decimals: 18, class: 'governance', quirks: [], maxTradeUsd: 5_000, why: 'GNS/WETH Camelot V3 ($171k) and Uniswap V3' },
    { symbol: 'LAVA', address: addr('0x11e969e9B3f89cB16D686a03Cd8508C9fC0361AF'), decimals: 6, class: 'governance', quirks: ['bridged'], maxTradeUsd: 5_000, why: 'LAVA/USDT0 Pancake V3 ($156k), LAVA/WETH Uniswap V3 x2. 14 Dec: too shallow near the price (under MIN_POOL_DEPTH_USD), no loops' },
    { symbol: 'VSN', address: addr('0x6fBBbD8bFB1cd3986B1D05e7861a0F62F87DB74b'), decimals: 18, class: 'governance', quirks: ['upgradeable'], maxTradeUsd: 5_000, why: 'VSN/USDC Pancake V3 ($682k) and Uniswap V4 ($1M). 14 Dec: too shallow near the price (under MIN_POOL_DEPTH_USD), no loops' },
    { symbol: 'SOL', address: addr('0x2bcC6D6CdBbDC0a4071e48bb3B969b06B3330c07'), decimals: 9, class: 'major', quirks: ['bridged', 'upgradeable'], maxTradeUsd: 5_000, why: 'Wormhole SOL: SOL/WETH Uniswap V3 ($148k), SOL/USDC V3 and V4. 14 Dec: too shallow near the price (under MIN_POOL_DEPTH_USD), no loops' },
    { symbol: 'MAGIC', address: addr('0x539bdE0d7Dbd336b79148AA742883198BBF60342'), decimals: 18, class: 'governance', quirks: [], maxTradeUsd: 5_000, why: 'MAGIC/WETH SushiSwap ($155k) and Uniswap V3. 14 Dec: too shallow near the price (under MIN_POOL_DEPTH_USD), no loops' },
  ],
  base: [
    { symbol: 'LBTC', address: addr('0xecAc9C5F704e954931349Da37F60E39f515c11c1'), decimals: 8, class: 'major', quirks: ['upgradeable'], maxTradeUsd: 25_000, why: 'BTC look-alike vs cbBTC' },
    { symbol: 'tBTC', address: addr('0x236aa50979D5f3De3Bd1Eeb40E81137F22ab794b'), decimals: 18, class: 'major', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'BTC look-alike vs cbBTC' },
    { symbol: 'wrsETH', address: addr('0xEDfa23602D0EC14714057867A78d01e94176BEA0'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'ETH look-alike (restaking)' },
    { symbol: 'ezETH', address: addr('0x2416092f143378750bb29b79eD961ab195CcEea5'), decimals: 18, class: 'lst', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'ETH look-alike (restaking)' },
    { symbol: 'GHO', address: addr('0x6Bb7a212910682DCFdbd5BCBb3e28FB4E8da10Ee'), decimals: 18, class: 'stable', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'Aave stablecoin' },
    { symbol: 'AAVE', address: addr('0x63706e401c06ac8513145b7687A14804d17f814b'), decimals: 18, class: 'governance', quirks: ['bridged'], maxTradeUsd: 25_000, why: 'Aave reserve' },
    { symbol: 'VIRTUAL', address: addr('0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b'), decimals: 18, class: 'governance', quirks: [], maxTradeUsd: 15_000, why: 'Base-native token with deep Aerodrome/Uniswap pools' },
  ],
};
