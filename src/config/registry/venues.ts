/**
 * Venue / protocol allowlist registry and flash-loan waterfall.
 *
 * Execution model: the UnifiedExecutor swaps against *pools* directly (V2 pair.swap,
 * V3/Slipstream/Pancake pool.swap with callback, v4 PoolManager.swap inside unlock()).
 * Pools are authenticated on-chain by recomputing their CREATE2 address from the
 * allowlisted factory/deployer + init-code hash below (or factory.getPool() for clone
 * factories like Aerodrome/Slipstream). Routers and quoters are kept for off-chain
 * quoting, simulation and fallback paths only.
 */
import type { Address } from 'viem';
import { addr, CANONICAL } from '../address.js';
import type { ChainKey, ChainProtocols, Erc4626Vault, FlashLoanSource } from '../types.js';

/** Uniswap V2 pair init code hash (shared by the official V2 deployments on L2s). */
const UNI_V2_INIT_HASH = '0x96e8ac4277198ff8b6f785478aa9a39f403cb768dd02cbee326c3e7da348845f';
/** Uniswap V3 pool init code hash. */
const UNI_V3_INIT_HASH = '0xe34f199b19b2b4f47f68442619d555527d244f78a3297ea89325f843f87b8b54';
/** PancakeSwap V3 pool init code hash (pools deployed by PancakeV3PoolDeployer). */
const PCS_V3_INIT_HASH = '0x6ce8eb472fa82df5469c6ab6d485f17c3ad13c8cd7af59b3d4a8026c5ce0f7e2';

const UNI_V3_FEE_TIERS = { 100: 1, 500: 10, 3000: 60, 10000: 200 } as const;
const PCS_V3_FEE_TIERS = { 100: 1, 500: 10, 2500: 50, 10000: 200 } as const;

/** Uniswap V3 core is at the same addresses on Arbitrum, OP and Polygon. */
const UNI_V3_LEGACY = {
  factory: addr('0x1F98431c8aD98523631AE4a59f267346ea31F984'),
  swapRouter: addr('0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45'),
  quoterV2: addr('0x61fFE014bA17989E743c5F6cB21bF9697530B21e'),
  poolDeployer: addr('0x1F98431c8aD98523631AE4a59f267346ea31F984'),
  poolInitCodeHash: UNI_V3_INIT_HASH,
  feeTiers: UNI_V3_FEE_TIERS,
} as const;

/** PancakeSwap V3 factory + deployer share addresses across Base / Arbitrum. */
const PCS_FACTORY = addr('0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865');
const PCS_DEPLOYER = addr('0x41ff9AA7e16B8B1a8a8dc4f0eFacd93D02d071c9');
const PCS_QUOTER_V2 = addr('0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997');

/**
 * SushiSwap (TODO 15 Dec §5b). Source: the `sushi` npm package v7.7.1 published by Sushi
 * (evm/config/features/sushiswap-v2.js and sushiswap-v3.js). V3 uses Uniswap V3's pool init code
 * hash; V2 its own. Run `npm run verify:registry` against live RPCs before the owner's setVenue.
 */
const SUSHI_V2_INIT_HASH = '0xe18a34eb0e04b04f7a0ac29a6e80748dca96319b42c54d679cb821dca90c6303';
/** Sushi V3 fee tiers we track (its 2% and 4% tiers hold nothing among our tokens). */
const SUSHI_V3_FEE_TIERS = { 100: 1, 500: 10, 3000: 60, 10000: 200 } as const;
/** Not used by the engine (it swaps against pools directly); kept zero rather than guessed. */
const NO_ROUTER = addr('0x0000000000000000000000000000000000000000');

/**
 * Morpho Blue (TODO 15 Dec §2). Source: npm `@morpho-org/morpho-ts` 4.7.0, lib/cjs/addresses.js
 * (blue, adaptiveCurveIrm, deployment blocks). Base uses the canonical address; Arbitrum doesn't.
 */
const MORPHO = {
  base: { address: addr('0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb'), adaptiveCurveIrm: addr('0x46415998764C29aB2a25CbeA6254146D50D22687'), deployBlock: 13_977_148 },
  arbitrum: { address: addr('0x6c247b1F6182318877311737BaC0844bAa518F5e'), adaptiveCurveIrm: addr('0x66F30587FB8D4206918deb78ecA7d5eBbafD06DA'), deployBlock: 296_446_593 },
} as const;

/**
 * Camelot (Arbitrum). Source: docs.camelot.exchange, Contracts > Arbitrum > One (Mainnet), read 12 Dec
 * 2026. The executor authenticates both through the factory's own lookup, so no init hash is used.
 */
const CAMELOT = {
  v2: { factory: addr('0x6EcCab422D763aC031210895C81787E87B43A652'), router: addr('0xc873fEcbd354f5A56E00E710B90EF4201db2448d'), pairInitCodeHash: '0xa856464ae65f7619087bc369daaf7e387dae1e5af69cfa7935850ebf754b04c1' as const },
  v3: { factory: addr('0x1a3c9B1d2F0529D97f2afC5136Cc23e58f1FD35B'), quoter: addr('0x0Fc73040b26E9bC8514fA028D998E73A254Fa76E'), swapRouter: addr('0x1F721E2E82F6676FCE4eA07A5958cF098D339e18') },
};

/**
 * Ramses V3 (Arbitrum). Source: ramses.xyz/docs contract addresses (Arbitrum, V3 AMM) and
 * RamsesExchange/ramses-v3-contracts RamsesV3PoolDeployer.sol (salt) and RamsesV3Factory.sol (tick
 * spacings 1/5/10/50/100/200), read 12 Dec 2026.
 */
const RAMSES_V3 = {
  factory: addr('0xd0019e86edB35E1fedaaB03aED5c3c60f115d28b'),
  swapRouter: addr('0x4730e03EB4a58A5e20244062D5f9A99bCf5770a6'),
  quoterV2: addr('0x00d4FeA3Dd90C4480992f9c7Ea13b8a6A8F7E124'),
  poolDeployer: addr('0xb722efaAbe807FAeA16068f595EaA9aa1a62CECD'),
  poolInitCodeHash: '0x892f127ed4b26ca352056c8fb54585a3268f76f97fdd84d5836ef4bda8d8c685' as const,
  feeTiers: { 1: 1, 5: 5, 10: 10, 50: 50, 100: 100, 200: 200 } as const,
};

const AAVE_V3_LEGACY = {
  // Arbitrum / OP / Polygon / Avalanche share these addresses.
  pool: addr('0x794a61358D6845594F94dc1DB02A252b5b4814aD'),
  addressesProvider: addr('0xa97684ead0e402dC232d5A977953DF7ECBaB3CDb'),
} as const;

export const PROTOCOLS = {
  base: {
    uniswapV2: {
      factory: addr('0x8909Dc15e40173Ff4699343b6eB8132c65e18eC6'),
      router: addr('0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24'),
      pairInitCodeHash: UNI_V2_INIT_HASH,
      feeBps: 30,
    },
    uniswapV3: {
      factory: addr('0x33128a8fC17869897dcE68Ed026d694621f6FDfD'),
      swapRouter: addr('0x2626664c2603336E57B271c5C0b26F421741e481'),
      quoterV2: addr('0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a'),
      poolDeployer: addr('0x33128a8fC17869897dcE68Ed026d694621f6FDfD'),
      poolInitCodeHash: UNI_V3_INIT_HASH,
      feeTiers: UNI_V3_FEE_TIERS,
    },
    sushiV2: {
      factory: addr('0x71524B4f93c58fcbF659783284E38825f0622859'),
      router: addr('0x6BDED42c6DA8FBf0d2bA55B2fa120C5e0c8D7891'),
      pairInitCodeHash: SUSHI_V2_INIT_HASH,
      feeBps: 30,
    },
    sushiV3: {
      factory: addr('0xc35DADB65012eC5796536bD9864eD8773aBc74C4'),
      swapRouter: NO_ROUTER,
      quoterV2: addr('0xb1E835Dc2785b52265711e17fCCb0fd018226a6e'),
      poolDeployer: addr('0xc35DADB65012eC5796536bD9864eD8773aBc74C4'),
      poolInitCodeHash: UNI_V3_INIT_HASH,
      feeTiers: SUSHI_V3_FEE_TIERS,
    },
    uniswapV4: {
      poolManager: addr('0x498581fF718922c3f8e6A244956aF099B2652b2b'),
      stateView: addr('0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71'),
      quoter: addr('0x0d5e0F971ED27FBfF6c2837bf31316121532048D'),
      universalRouter: addr('0x6fF5693b99212Da76ad316178A184AB56D299b43'),
    },
    pancakeV3: {
      factory: PCS_FACTORY,
      swapRouter: addr('0x678Aa4bF4E210cf2166753e054d5b7c31cc7fa86'),
      quoterV2: PCS_QUOTER_V2,
      poolDeployer: PCS_DEPLOYER,
      poolInitCodeHash: PCS_V3_INIT_HASH,
      feeTiers: PCS_V3_FEE_TIERS,
    },
    aerodromeV2: {
      router: addr('0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43'),
      poolFactory: addr('0x420DD381b31aEf6683db6B902084cB0FFECe40Da'),
    },
    slipstream: {
      factories: [
        addr('0x5e7BB104d84c7CB9B682AaC2F3d509f5F406809A'), // original CL factory (router/quoter below bind to this one)
        addr('0xaDe65c38CD4849aDBA595a4323a8C7DdfE89716a'), // second CL factory
        // Aero (Aerodrome + Velodrome, Oct 2026) CL factory: same getPool(t0, t1, tickSpacing) and
        // pool interface, own voter 0x3824...4078. Hosts EURC/USDC, ZARP/USDC, CADC/USDC (read on chain 14 Dec).
        addr('0x9CB220581b91b0C83223012FE69688b92aD07a76'),
      ],
      swapRouter: addr('0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5'),
      quoter: addr('0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0'),
      tickSpacings: [1, 10, 50, 100, 200, 2000],
    },
    balancerV2: { vault: CANONICAL.balancerV2Vault },
    balancerV3: { vault: CANONICAL.balancerV3Vault },
    curve: {
      pools: [
        {
          address: addr('0xf6C5F01C7F3148891ad0e19DF78743D31E390D1f'),
          name: '4pool (USDC/USDbC/axlUSDC/crvUSD)',
          coins: [
            addr('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
            addr('0xd9aAEc86B65D86f6A7B5B1b0c42FFA531710b6CA'),
            addr('0xEB466342C4d449BC9f53A865D5Cb90586f405215'),
            addr('0x417Ac0e078398C154EdFadD9Ef675d30Be60Af93'),
          ],
          kind: 'stableswap',
        },
      ],
    },
    aaveV3: {
      pool: addr('0xA238Dd80C259a72e81d7e4664a9801593F98d1c5'),
      addressesProvider: addr('0xe20fCBdBfFC4Dd138cE8b2E6FBb6CB49777ad64D'),
      oracle: addr('0x2Cc0Fc26eD4563A5ce5e8bdcfe1A2878676Ae156'),
      dataProvider: addr('0x0F43731EB8d45A581f4a36DD74F5f358bc90C73A'),
    },
    morphoBlue: MORPHO.base,
    erc4626: [
      { address: addr('0xc1256Ae5FF1cf2719D4937adb3bbCCab2E00A2Ca'), symbol: 'mwUSDC', asset: addr('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), decimals: 18, protocol: 'metamorpho' },
      { address: addr('0x7BfA7C4f149E7415b73bdeDfe609237e29CBF34A'), symbol: 'sparkUSDC', asset: addr('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), decimals: 18, protocol: 'metamorpho' },
      { address: addr('0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61'), symbol: 'gtUSDCp', asset: addr('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), decimals: 18, protocol: 'metamorpho' },
      { address: addr('0xbeeF010f9cb27031ad51e3333f9aF9C6B1228183'), symbol: 'steakUSDC', asset: addr('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), decimals: 18, protocol: 'metamorpho' },
      { address: addr('0xa0E430870c4604CcfC7B38Ca7845B1FF653D0ff1'), symbol: 'mwETH', asset: addr('0x4200000000000000000000000000000000000006'), decimals: 18, protocol: 'metamorpho' },
      { address: addr('0xA2Cac0023a4797b4729Db94783405189a4203AFc'), symbol: 'Re7WETH', asset: addr('0x4200000000000000000000000000000000000006'), decimals: 18, protocol: 'metamorpho' },
      { address: addr('0xf42f5795D9ac7e9D757dB633D693cD548Cfd9169'), symbol: 'fUSDC', asset: addr('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'), decimals: 6, protocol: 'fluid' },
    ],
  },

  arbitrum: {
    uniswapV2: {
      factory: addr('0xf1D7CC64Fb4452F05c498126312eBE29f30Fbcf9'),
      router: addr('0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24'),
      pairInitCodeHash: UNI_V2_INIT_HASH,
      feeBps: 30,
    },
    uniswapV3: UNI_V3_LEGACY,
    sushiV2: {
      factory: addr('0xc35DADB65012eC5796536bD9864eD8773aBc74C4'),
      router: addr('0x1b02dA8Cb0d097eB8D57A175b88c7D8b47997506'),
      pairInitCodeHash: SUSHI_V2_INIT_HASH,
      feeBps: 30,
    },
    ramsesV3: RAMSES_V3,
    camelotV2: CAMELOT.v2,
    camelotV3: CAMELOT.v3,
    sushiV3: {
      factory: addr('0x1af415a1EbA07a4986a52B6f2e7dE7003D82231e'),
      swapRouter: NO_ROUTER,
      quoterV2: addr('0x0524E833cCD057e4d7A296e3aaAb9f7675964Ce1'),
      poolDeployer: addr('0x1af415a1EbA07a4986a52B6f2e7dE7003D82231e'),
      poolInitCodeHash: UNI_V3_INIT_HASH,
      feeTiers: SUSHI_V3_FEE_TIERS,
    },
    uniswapV4: {
      poolManager: addr('0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32'),
      stateView: addr('0x76Fd297e2D437cd7f76d50F01AfE6160f86e9990'),
      quoter: addr('0x3972C00f7ed4885e145823eb7C655375d275A1C5'),
      universalRouter: addr('0xA51afAFe0263b40EdaEf0Df8781eA9aa03E381a3'),
    },
    pancakeV3: {
      factory: PCS_FACTORY,
      swapRouter: addr('0x32226588378236Fd0c7c4053999F88aC0e5cAc77'),
      quoterV2: PCS_QUOTER_V2,
      poolDeployer: PCS_DEPLOYER,
      poolInitCodeHash: PCS_V3_INIT_HASH,
      feeTiers: PCS_V3_FEE_TIERS,
    },
    balancerV2: { vault: CANONICAL.balancerV2Vault },
    balancerV3: { vault: CANONICAL.balancerV3Vault },
    curve: {
      pools: [
        {
          address: addr('0x7f90122BF0700F9E7e1F688fe926940E8839F353'),
          name: '2pool (USDC.e/USDT0)',
          coins: [
            addr('0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8'),
            addr('0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9'),
          ],
          kind: 'stableswap',
        },
      ],
    },
    aaveV3: {
      ...AAVE_V3_LEGACY,
      oracle: addr('0xb56c2F0B653B2e0b10C9b928C8580Ac5Df02C7C7'),
      dataProvider: addr('0x243Aa95cAC2a25651eda86e80bEe66114413c43b'),
    },
    morphoBlue: MORPHO.arbitrum,
    erc4626: [
      { address: addr('0x1A996cb54bb95462040408C06122D45D6Cdb6096'), symbol: 'fUSDC', asset: addr('0xaf88d065e77c8cC2239327C5EDb3A432268e5831'), decimals: 6, protocol: 'fluid' },
      { address: addr('0x4A03F37e7d3fC243e3f99341d36f4b829BEe5E03'), symbol: 'fUSDT', asset: addr('0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9'), decimals: 6, protocol: 'fluid' },
      { address: addr('0x45Df0656F8aDf017590009d2f1898eeca4F0a205'), symbol: 'fWETH', asset: addr('0x82aF49447D8a07e3bd95BD0d56f35241523fBab1'), decimals: 18, protocol: 'fluid' },
    ],
  },

  // ------------------------------- templates -------------------------------
  // Populated and spot-checked on-chain, but still disabled: each must pass
  // `npm run verify:registry -- --strict <chain>` and get its own venue/vault
  // review before `enabled` is flipped.

  polygon: {
    uniswapV3: UNI_V3_LEGACY,
    uniswapV4: {
      poolManager: addr('0x67366782805870060151383F4BbFF9daB53e5cD6'),
      stateView: addr('0x5eA1bD7974c8A611cBAB0bDCAFcB1D9CC9b3BA5a'),
      quoter: addr('0xb3d5c3dfc3a7aebff71895a7191796bffc2c81b9'),
      universalRouter: addr('0x1095692A6237d83C6a72F3F5eFEdb9A670C49223'),
    },
    balancerV2: { vault: CANONICAL.balancerV2Vault },
    aaveV3: {
      ...AAVE_V3_LEGACY,
      oracle: addr('0xb023e699F5a33916Ea823A16485e259257cA8Bd1'),
      dataProvider: addr('0x243Aa95cAC2a25651eda86e80bEe66114413c43b'),
    },
  },

  optimism: {
    uniswapV3: UNI_V3_LEGACY,
    uniswapV4: {
      poolManager: addr('0x9a13F98Cb987694C9F086b1F5eB990EeA8264Ec3'),
      stateView: addr('0xc18a3169788F4F75A170290584ECA6395C75Ecdb'),
      quoter: addr('0x1f3131a13296fb91c90870043742c3cdbff1a8d7'),
      universalRouter: addr('0x851116D9223fabED8E56C0E6b8Ad0c31d98B3507'),
    },
    balancerV2: { vault: CANONICAL.balancerV2Vault },
    aaveV3: {
      ...AAVE_V3_LEGACY,
      oracle: addr('0xD81eb3728a631871a7eBBaD631b5f424909f0c77'),
      dataProvider: addr('0x243Aa95cAC2a25651eda86e80bEe66114413c43b'),
    },
  },

  avalanche: {
    uniswapV3: {
      factory: addr('0x740b1c1de25031C31FF4fC9A62f554A55cdC1baD'),
      swapRouter: addr('0xbb00FF08d01D300023C629E8fFfFcb65A5a578cE'),
      quoterV2: addr('0xbe0F5544EC67e9B3b2D979aaA43f18Fd87E6257F'),
      poolDeployer: addr('0x740b1c1de25031C31FF4fC9A62f554A55cdC1baD'),
      poolInitCodeHash: UNI_V3_INIT_HASH,
      feeTiers: UNI_V3_FEE_TIERS,
    },
    uniswapV4: {
      poolManager: addr('0x06380C0e0912312B5150364B9DC4542BA0DbBc85'),
      stateView: addr('0xc3c9e198c735a4b97e3e683f391ccbdd60b69286'),
      quoter: addr('0xbe40675bb704506a3c2ccfb762dcfd1e979845c2'),
      universalRouter: addr('0x94b75331AE8d42C1b61065089B7d48FE14aA73b7'),
    },
    balancerV2: { vault: CANONICAL.balancerV2Vault },
    aaveV3: {
      ...AAVE_V3_LEGACY,
      oracle: addr('0xEBd36016B3eD09D4693Ed4251c67Bd858c3c7C9C'),
      dataProvider: addr('0x243Aa95cAC2a25651eda86e80bEe66114413c43b'),
    },
  },
} as const satisfies Record<ChainKey, ChainProtocols>;

/**
 * Flash-loan waterfall, in priority order. The strategy layer picks the first source
 * that (a) has enough liquidity of the borrowed token and (b) does not conflict with
 * the route (e.g. you cannot borrow from Balancer V2 and swap through a Balancer V2
 * pool in the same call while the vault is locked; same for v4 PoolManager — in that
 * case the v4 legs are simply settled inside the same unlock()).
 *
 *   1. Uniswap v4 PoolManager — unlock() -> take() -> ... -> settle(); 0 fee, and v4
 *      hops net out via flash accounting with no intermediate transfers.
 *   2. Balancer V2 Vault — flashLoan(); 0 fee (protocol flash fee is governance-set,
 *      re-checked at boot).
 *   3. Balancer V3 Vault — unlock() + sendTo()/settle(); 0 fee.
 *   4. Aave V3 Pool — flashLoanSimple(); FLASHLOAN_PREMIUM_TOTAL (5 bps at time of writing).
 */
export const FLASH_LOAN_WATERFALL: Record<ChainKey, readonly FlashLoanSource[]> = {
  base: [
    { kind: 'uniswapV4', address: PROTOCOLS.base.uniswapV4.poolManager, expectedFeeBps: 0 },
    { kind: 'balancerV2', address: CANONICAL.balancerV2Vault, expectedFeeBps: 0 },
    { kind: 'balancerV3', address: CANONICAL.balancerV3Vault, expectedFeeBps: 0 },
    // Only used once the executor has Morpho support (engine checks morpho() at start).
    { kind: 'morphoBlue', address: MORPHO.base.address, expectedFeeBps: 0 },
    { kind: 'aaveV3', address: PROTOCOLS.base.aaveV3.pool, expectedFeeBps: 5 },
  ],
  arbitrum: [
    { kind: 'uniswapV4', address: PROTOCOLS.arbitrum.uniswapV4.poolManager, expectedFeeBps: 0 },
    { kind: 'balancerV2', address: CANONICAL.balancerV2Vault, expectedFeeBps: 0 },
    { kind: 'balancerV3', address: CANONICAL.balancerV3Vault, expectedFeeBps: 0 },
    { kind: 'morphoBlue', address: MORPHO.arbitrum.address, expectedFeeBps: 0 },
    { kind: 'aaveV3', address: PROTOCOLS.arbitrum.aaveV3.pool, expectedFeeBps: 5 },
  ],
  polygon: [
    { kind: 'uniswapV4', address: PROTOCOLS.polygon.uniswapV4.poolManager, expectedFeeBps: 0 },
    { kind: 'balancerV2', address: CANONICAL.balancerV2Vault, expectedFeeBps: 0 },
    { kind: 'aaveV3', address: PROTOCOLS.polygon.aaveV3.pool, expectedFeeBps: 5 },
  ],
  optimism: [
    { kind: 'uniswapV4', address: PROTOCOLS.optimism.uniswapV4.poolManager, expectedFeeBps: 0 },
    { kind: 'balancerV2', address: CANONICAL.balancerV2Vault, expectedFeeBps: 0 },
    { kind: 'aaveV3', address: PROTOCOLS.optimism.aaveV3.pool, expectedFeeBps: 5 },
  ],
  avalanche: [
    { kind: 'uniswapV4', address: PROTOCOLS.avalanche.uniswapV4.poolManager, expectedFeeBps: 0 },
    { kind: 'balancerV2', address: CANONICAL.balancerV2Vault, expectedFeeBps: 0 },
    { kind: 'aaveV3', address: PROTOCOLS.avalanche.aaveV3.pool, expectedFeeBps: 5 },
  ],
};

export function getProtocols(chain: ChainKey): ChainProtocols {
  return PROTOCOLS[chain];
}

export function getVaults(chain: ChainKey): readonly Erc4626Vault[] {
  return (PROTOCOLS[chain] as ChainProtocols).erc4626 ?? [];
}

/**
 * Every contract address the executor is allowed to touch on a chain (venues, flash
 * sources, vaults). This is the seed for the on-chain venue allowlist and for the
 * signer daemon's independent `to`/target checks.
 */
export function venueAllowlist(chain: ChainKey): Address[] {
  const p = PROTOCOLS[chain] as ChainProtocols;
  const out = new Set<Address>();
  const add = (a?: Address) => a && a !== '0x0000000000000000000000000000000000000000' && out.add(a);
  add(p.uniswapV2?.factory);
  add(p.uniswapV3?.factory);
  add(p.morphoBlue?.address);
  add(p.uniswapV3?.poolDeployer);
  add(p.pancakeV3?.factory);
  add(p.pancakeV3?.poolDeployer);
  add(p.uniswapV4?.poolManager);
  add(p.aerodromeV2?.poolFactory);
  p.slipstream?.factories.forEach(add);
  add(p.balancerV2?.vault);
  add(p.balancerV3?.vault);
  p.curve?.pools.forEach((c) => add(c.address));
  add(p.aaveV3?.pool);
  p.erc4626?.forEach((v) => add(v.address));
  return [...out];
}
