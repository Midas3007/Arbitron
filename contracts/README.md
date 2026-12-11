# contracts/

Foundry project (config in `/foundry.toml`: solc 0.8.28, `evm_version = cancun`, `via_ir`, `optimizer_runs = 10_000`).

| Path | What |
|---|---|
| `src/UnifiedExecutor.sol` | Single-entry atomic executor (23.6 KB runtime; EIP-170 limit is 24 KB) |
| `src/libraries/ExecutorTypes.sol` | `Plan`, `Hop`, `LiquidationParams`, strategy / flash-source / venue ids |
| `src/interfaces/IExternal.sol` | Minimal hand-written interfaces for v4, Balancer, Aave, AMMs, ERC-4626 |
| `script/AllowlistSeeder.sol` | Deploy + seed from `script/allowlist/<chain>.json` (shared by deploy and fork tests) |
| `script/Deploy.s.sol` | Production deploy |
| `script/allowlist/*.json` | **Generated** from the TS registry by `npm run gen:allowlist` (a vitest test fails if stale) |
| `test/UnifiedExecutor.unit.t.sol` | Fork-free: access control, callback gating, validation, mock-pool CREATE2 / partial fill / overcharge |
| `test/fork/` | Base + Arbitrum mainnet-fork tests |

## Calldata spec (what the signer daemon decodes)

```solidity
function execute(uint8 strategyId, bytes payload) returns (uint256 profit)   // payload = abi.encode(Plan)

struct Plan {
    uint8   flashSource;   // 0 NONE · 1 UNIV4 · 2 BALANCER_V2 · 3 BALANCER_V3 · 4 AAVE_V3
    bool    flashNative;   // UNIV4 only: borrow native ETH, wrapped to flashToken (= wrapped native)
    address flashToken;    // borrowed token AND the token profit is asserted in
    uint256 flashAmount;
    uint256 minProfit;     // must be > 0; net of principal + flash fee + all swap fees
    uint64  deadline;      // unix seconds (block.number is the L1 block on Arbitrum)
    Hop[]   hops;          // 1..6, chained exact-in, must end in flashToken
    bytes   extra;         // LIQUIDATION: abi.encode(LiquidationParams)
}
struct Hop { uint8 venue; address venueKey; address pool; address tokenIn; address tokenOut; uint256 minOut; bytes data; }
struct LiquidationParams { address collateralAsset; address debtAsset; address user; uint256 debtToCover; }
```

| strategyId | Shape enforced on-chain |
|---|---|
| `0` CROSS_DEX | exactly 2 hops, A → B → A |
| `1` TRIANGULAR | exactly 3 hops, A → B → C → A, three distinct tokens |
| `2` LIQUIDATION | `liquidationCall(collateral, debt=flashToken, user, debtToCover)`, then 1–6 hops collateral → debt |
| `3` ERC4626 | 2–4 hops starting and ending in flashToken, at least one deposit/redeem leg |

| venue | `venueKey` | pool authentication | `data` |
|---|---|---|---|
| 1 UNIV2 | factory | CREATE2(factory, keccak(t0,t1), initHash) | — |
| 2 AERODROME_V2 | PoolFactory | `factory.getPool(tIn, tOut, stable)` | `bool stable` |
| 3 UNIV3 | factory | CREATE2(factory, keccak(t0,t1,fee), initHash) | `uint24 fee` |
| 4 PANCAKE_V3 | **PoolDeployer** | CREATE2(deployer, …, initHash) | `uint24 fee` |
| 5 SLIPSTREAM | CL factory | `factory.getPool(t0, t1, tickSpacing)` | `int24 tickSpacing` |
| 6 UNIV4 | — | trusted PoolManager; hooks must be allowlisted | `(PoolKey, bytes hookData)` |
| 7 CURVE | — | pool allowlisted + `coins(i/j)` checked | `(int128 i, int128 j, bool uint256Indices)` |
| 8 BALANCER_V2 | — | trusted Vault (cannot combine with a Balancer V2 flash: vault is nonReentrant) | `bytes32 poolId` |
| 9/10 ERC4626 deposit/redeem | — | vault allowlisted + `asset()` checked | — |

## Security properties (and the test that pins each)

- Only operators can `execute` and only the owner (Ownable2Step) can change allowlists or withdraw. Operators can pause but not unpause. *(unit: `test_execute_onlyOperator`, `test_admin_onlyOwner`, `test_pause_*`)*
- Every callback is gated by EIP-1153 transient state: we must be mid-`execute`, `msg.sender` must be the exact contract just called, and flash callbacks must echo the exact data hash. Arms are single-use. *(unit: `test_callbacks_rejectUnsolicitedCalls`; fork: `test_attacker_cannotTrigger{Balancer,Aave}FlashCallback`)*
- Counterfeit pools and venue-kind confusion are rejected by authentication. *(fork: `test_rejectsCounterfeitPool`, `test_rejectsVenueKindMismatch`; unit: mock-pool CREATE2 positive path)*
- V3 callbacks cannot over-charge, and partial fills revert instead of stranding input. *(unit: `test_v3Hop_overchargingCallbackReverts`, `test_v3Hop_partialFillReverts`)*
- No approval survives a transaction. *(fork: `_assertClean` in Aave/Curve/ERC-4626/liquidation tests)*
- Losses revert with `RepaymentShortfall` when the flash can't be repaid, or `InsufficientProfit` when it can but the net is below `minProfit`. *(fork + unit)*
- Native ETH is only accepted from WETH and the PoolManager.

## Fork test results

Last run on 2026-12-10, Base block 68,486,689 and Arbitrum block 531,976,556. All 43 tests pass: 20 unit, 17 Base, 6 Arbitrum.

Each profitable test first moves the price of one real pool by 1.5% (`_dislocateV3`, bounded by `sqrtPriceLimitX96`) or skews a Curve pool. It then picks a trade size by trying candidates in EVM snapshots and executes the best one. Gas is the `execute` call with cold storage, which is what a real transaction pays.

| Scenario | Flash | Best size | Profit | Gas |
|---|---|---|---|---|
| Base cross-DEX UniV3 → Slipstream | v4 (USDC) | 20,000 USDC | 112.4 USDC | 476k |
| Base cross-DEX UniV3 → v4 ETH/USDC (native settle) | v4 | 2,000 USDC | 11.2 USDC | 273k |
| Base cross-DEX v4 first hop (no take/transfer) → UniV3 | v4 | 2,000 USDC | 12.1 USDC | 290k |
| Base cross-DEX, native-ETH flash | v4 (ETH) | 1 WETH | 0.0080 WETH | 307k |
| Base cross-DEX UniV3 → PancakeV3 | Balancer V2 | 2,493 USDC | 28.1 USDC | 441k |
| Base cross-DEX UniV3 → Aerodrome V2 | Balancer V3 | 663 USDC | 7.6 USDC | 306k |
| Base cross-DEX UniV3 → UniV2 | Aave V3 | 1,000 USDC | 10.0 USDC | 359k |
| Base triangular USDC→WETH→cbBTC→USDC | Aave V3 | 5,000 USDC | 19.1 USDC | 766k |
| Base ERC-4626 steakUSDC deposit+redeem + 2 DEX legs | v4 | 20,000 USDC | 112.4 USDC | 979k |
| Base Aave liquidation (WETH coll., oracle −15%) → UniV3 | v4 | 11,905 USDC debt | 2,710.8 USDC | 399k |
| Arbitrum cross-DEX UniV3 → PancakeV3 | Balancer V2 (WETH) | 5 WETH | 0.041 WETH | 692k |
| Arbitrum cross-DEX UniV3 → PancakeV3 | Balancer V3 (WETH) | 0.386 WETH | 0.0053 WETH | 313k |
| Arbitrum cross-DEX UniV3 → PancakeV3 | Aave V3 | 5,000 USDC | 47.6 USDC | 606k |
| Arbitrum triangular USDC→USDC.e→USDT0 (Curve)→USDC | v4 | 10,000 USDC | 4.1 USDC | 436k |
| Arbitrum ERC-4626 Fluid fUSDC + 2 DEX legs | v4 | 5,000 USDC | 50.1 USDC | 718k |

These profits come from the induced price moves, so they show the mechanics work. They don't tell you what live market edge to expect.

## Running

```bash
npm run forge:test
```

```bash
BASE_FORK_RPC_URL=https://... ARBITRUM_FORK_RPC_URL=https://... FORK_BLOCK=<n> npm run forge:test:fork
```

The fork tests default to public RPCs. Pin `FORK_BLOCK` so forge caches state; a cold run takes about 3 minutes per chain on public endpoints. A pruned (non-archive) node only serves recent blocks, so either pin a fresh block or use an archive endpoint.

## Deploying

```bash
npm run gen:allowlist
```

```bash
CHAIN=base OWNER_ADDRESS=0xCold... EXECUTION_WALLET=0xHot... forge script contracts/script/Deploy.s.sol --rpc-url base --broadcast --ledger
```

Ownership then passes through Ownable2Step: `OWNER_ADDRESS` must call `acceptOwnership()`.

## Pre-swap price checks and zero float

- `Plan.checks` (max 4): `{pool, minSqrtPriceX96, maxSqrtPriceX96}` for UniV3/PancakeV3/Slipstream pools. Read with a
  10k-gas-bounded `slot0()` staticcall before validation and before the flash loan; outside the band → `GapGone(pool, sqrtP, min, max)`.
  The signer only accepts checks on pools the route itself trades.
- Lost race on Base (UniV3 → Slipstream, 20k USDC, gap closed by a rival): 478,234 gas without a check, 19,303 with one.
- Profit is transferred to `owner()` at the end of `execute()`; the executor holds nothing between trades (+4.6k gas).
- Gas-wallet refill (`setTopUp(below, to)`, default 0.002 / 0.004 ETH): when the profit is in wrapped native and the
  calling operator holds less than `below`, up to `to - balance` of that profit is unwrapped and sent to it (stipend-only
  call; if the send fails it is re-wrapped and goes to the owner, so a refill can never fail a trade). The rest goes to
  the owner. Costs ~25k gas, only on trades that refill.
