# Arbitron

Modular multi-chain EVM arbitrage and liquidation engine. Primary chains are **Base** and **Arbitrum**. **Polygon PoS**, **OP Mainnet** and **Avalanche C-Chain** are typed templates you can switch on.

> Status: **Phase 2 done.** `UnifiedExecutor.sol` is fork-tested on Base and Arbitrum (43/43 tests pass). The off-chain engine isn't built yet, so it can't trade.

## Layout

```
contracts/                Foundry project — see contracts/README.md (calldata spec, security properties, fork results)
  src/                    UnifiedExecutor.sol, ExecutorTypes.sol, IExternal.sol
  script/                 Deploy.s.sol, AllowlistSeeder.sol, allowlist/<chain>.json (generated)
  test/                   unit + fork/ (Base, Arbitrum)
  lib/                    forge-std, openzeppelin-contracts v5.4.0 (submodules)
scripts/
  verify-registry.ts      On-chain verification of every registry address
  gen-allowlist.ts        Registry -> contracts/script/allowlist/<chain>.json
sidecar/revm-sim/         Optional Rust revm simulator (Phase 5)
src/
  config/
    types.ts              Chain / token / venue / flash-source types
    address.ts            Checksummed address helper + canonical cross-chain addresses
    chains.ts             Chain registry (Base, Arbitrum verified; Polygon/OP/Avalanche templates)
    env.ts                Typed env loading; engine refuses to boot if it can see signer secrets
    registry/
      tokens.ts           Token allowlist + denylist (deny-by-default)
      venues.ts           Venue/protocol allowlist, ERC-4626 vaults, flash-loan waterfall
  core/                   Tx broadcaster, nonce mutex, gas + L1 fee, circuit breakers (Phase 3)
  signer/                 Isolated signer daemon over a Unix socket (Phase 3)
  watcher/                WS + Multicall3 market watcher, reorg/reconnect recovery (Phase 4)
  venues/                 Per-venue math/encoding adapters + intent/RFQ interface (Phases 4–5)
  engine/                 Log-price negative-cycle pruning, exact sizing & profitability (Phase 4)
  strategies/             Collector → Strategy → Executor pipelines (Phases 4–5)
  workers/                Liquidation Miner + Sentry (Phase 5)
  monitoring/             Metrics + alerts (Phase 5)
  sim/                    revm / eth_call / local simulator interface
test/config/              Offline registry + env consistency tests
.env.example              Engine env (no secrets)
.env.signer.example       Signer daemon env (secrets only live here)
```

## Commands

```bash
npm install
```

```bash
npm run typecheck
```

```bash
npm test
```

```bash
npm run verify:registry
```

```bash
npm run forge:test
```

```bash
FORK_BLOCK=<n> npm run forge:test:fork
```

The last command needs network access. It uses the `*_HTTP_RPC_URLS` env vars, or public RPCs when those are unset. Add `--strict` to make template chains fail the run too.

## Registry verification

`scripts/verify-registry.ts` checks more than "the address has code":

| Check | What it proves |
|---|---|
| ERC-20 `symbol()` / `decimals()` | The token is what we think it is. Decimals errors are the classic 10^12 mispricing. |
| `router.factory()` / `quoter.factory()` / `deployer()` | The periphery is bound to the core we allowlist. |
| `feeAmountTickSpacing(fee)` | The fee-tier → tick-spacing map matches the factory. |
| **CREATE2 pool derivation** (V2, V3, Pancake V3) | Factory/deployer + init-code hash are correct. The executor relies on this to authenticate swap callbacks. |
| v4 `stateView.poolManager()` / `quoter.poolManager()` | The v4 periphery points at the PoolManager we flash-borrow from. |
| Aave `provider.getPool/getPriceOracle/getPoolDataProvider` | Pool, oracle and data provider are the live ones. |
| Aave `FLASHLOAN_PREMIUM_TOTAL`, Balancer V2 flash fee | Flash-loan fees match the waterfall's `expectedFeeBps`. |
| ERC-4626 `asset()` / `convertToAssets` | The vault really is a synchronous 4626 vault over a registered token. |
| Curve `coins(i)` | Coin index order. |
| GasPriceOracle / ArbGasInfo | The L1 data-fee source responds. |

Last run (2026-12-10): Base 62/62, Arbitrum 52/52, Polygon 31/31, OP 32/32, Avalanche 29/29.

## Design notes from Phase 1

- **Base block time:** measured on-chain at 200 ms over 20k blocks. Arbitrum's target is 250 ms; measured average is about 290 ms because idle blocks are skipped. Head tracking uses `newHeads`/`logs` and `latest`, not Flashblocks.
- **Yield tokens on L2s are not ERC-4626 vaults.** `sUSDe`, `wstETH`, `weETH` and `sUSDS` on Base and Arbitrum are bridged ERC-20s with no `asset()` or `redeem()`. The registry marks them `yield-bridged`, so they trade on DEXes only. The executable 4626 venues are the MetaMorpho vaults on Base (Moonwell, Spark, Gauntlet, Steakhouse, Re7) and the Fluid fTokens on Base and Arbitrum.
- **Slipstream has two live CL factories on Base.** Both are allowlisted. The legacy router and quoter are bound to the first one.
- **Deny by default.** A token or venue that isn't in the registry doesn't exist for the engine, the signer or the executor. Fee-on-transfer and rebasing tokens can't be expressed in `TokenInfo`.
- **Two env files, two trust domains.** `.env` (engine) never contains keys, and `loadEngineEnv()` throws if it sees one. `.env.signer` is read only by the signer daemon. `DRY_RUN` defaults to `true`.
- **Ordering models differ.** Base and OP order by priority fee within a private sequencer mempool. Arbitrum is FCFS with a Timeboost express lane. Polygon and Avalanche have public mempools. The broadcaster (Phase 3) picks its bidding policy from `ordering`.
