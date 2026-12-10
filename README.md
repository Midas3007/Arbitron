<p align="center"><img src="assets/logo.svg" alt="Arbitron" width="700"></p>

# Arbitron

Modular multi-chain EVM arbitrage and liquidation engine. Primary chains are **Base** and **Arbitrum**. **Polygon PoS**, **OP Mainnet** and **Avalanche C-Chain** are typed templates you can switch on.

> Status: **Phase 3 done.** The executor is fork-tested on Base and Arbitrum, and the signing/broadcast path works end to end on an anvil Base fork (deploy → simulate → bid → isolated signer → mined, profitable tx). There is no opportunity detection yet (Phase 4), so the bot can't find trades by itself.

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

```bash
npm run e2e:anvil
```

```bash
SIGNER_ENV_FILE=/etc/arbitron/.env.signer npm run signer
```

`e2e:anvil` forks Base locally, deploys and seeds the executor, moves a pool with a real swap, and sends the arbitrage through the broadcaster and the signer daemon. It uses only anvil's public dev keys. `npm run signer` starts the signer daemon; run it as its own OS user with a `chmod 600` env file.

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

## Phase 3: signing and broadcasting

```
opportunity ──> TxBroadcaster (engine process, no keys)
                 1. circuit breaker gate
                 2. eth_call + eth_estimateGas at `latest` (execute() returns the profit)
                 3. sanity ceiling (edge > SANITY_MAX_PROFIT_BPS of notional = poisoned pool)
                 4. L2 gas + L1 data fee (GasPriceOracle.getL1Fee on OP stack)
                 5. bid: tip = min(cap, share × net edge / gas) on Base/OP; 0 on Arbitrum (FCFS)
                 6. net ≥ MIN_PROFIT_USD, else skip
                 7. on-chain minProfit raised to cover the tx's own gas
                 8. DRY_RUN → log theoretical PnL, stop
                 9. per-chain nonce lock ─unix socket─> signer daemon (own user, own env file)
                                                        decodes calldata, checks allowlists,
                                                        minProfit > 0, value 0, fee caps, rate limit
                10. send (private endpoint, else fan-out) → track → re-simulate + bump 12.5%,
                    or cancel with a 0-value self-transfer after the deadline / max bumps
                11. realised profit from the Executed event → breaker counters
```

- **One in-flight tx per chain.** The nonce lock is held until the tx is mined, replaced or cancelled. On 200–300 ms chains a stale arbitrage is worthless anyway, and this makes nonce gaps impossible.
- **The signer trusts nothing from the engine.** It signs only `execute()` on the configured executor (or a self-transfer cancel), with every token and venue in the registry allowlist, the engine's claimed token symbol/decimals matching the registry, a deadline at most 120 s ahead, and at most 8 signatures per nonce. There is no "sign arbitrary data" method.
- **KMS backend** (AWS KMS, `ECC_SECG_P256K1`): the key never leaves the HSM. DER signatures are normalised to low-s and the recovery id is derived locally. The test suite checks it signs byte-for-byte the same as the raw-key backend.
- **Circuit breakers** persist to `CB_STATE_DIR` so a restart doesn't reset the daily counters. Revert-rate and stuck-nonce halts stay latched until an operator resets them.

### E2E result (anvil fork of Base, block 68,493,878, UniV3 WETH/USDC moved ~150 bps)

| step | result |
|---|---|
| sizing (real simulator) | 2k → 26.7, 5k → 60.2, 10k → 98.2, **20k → 104.7 USDC**; 40k+ reverts (`RepaymentShortfall`) |
| DRY_RUN | net $100.31 projected, nothing signed |
| live | signed by the daemon, mined, 540,072 gas, **104.67 USDC realised**, ≈ $4.0 gas (tip capped at 5 gwei), net ≈ $100.66 |
| signer refusal | arbitrary calldata to the executor → `REJECTED` |

That profit comes from a dislocation we created ourselves on a fork. It shows the pipeline works. It says nothing about how often real opportunities of that size appear or how many we'd win against other bots.

## Field notes applied (lessons from a live bot)

Your field notes override the spec where they disagree. Here is where each lesson landed.

**Built now**

| lesson | what changed | measured |
|---|---|---|
| §3 check the price before the swap | `Plan.checks`: up to 4 pool `sqrtPriceX96` bands checked before the flash loan; `GapGone` on failure. The broadcaster can attach them automatically from `slot0` (`PRICE_CHECK_TOLERANCE_BPS`, off by default) | lost race on real Base pools: **19,303 gas vs 478,234** without the check (+21k base either way) |
| §0 never hold a float | profit is sent to the owner wallet inside `execute()` | +4.6k gas on a winning trade (~1%) |
| §3 retire old contracts | `src/config/registry/retired.ts`; engine won't boot and signer won't sign for a retired executor | |
| §4 measure the signer | `npm run bench:signer` | daemon adds **0.40 ms** median (0.88 vs 0.48 ms in-process), under the 1 ms bar, so it stays |
| §4.1 send to several RPCs | on sequencer chains the raw tx goes to the private endpoint and every public URL at once; first acceptance wins | |
| §4 timing breakdown | every trade logs data age, pick→submit, assess, sign, send, send→landed, block at send vs landed | e2e: assess 79 ms, sign 8 ms, send 2 ms, landed next block |
| §7 kill switch | `LIVE=0`, or `touch ./var/KILL` (no restart) | |
| §7 settings as clamped env vars | every money/speed setting has a hard range; out of range = refuse to boot | |
| §2.1 measured gas | `GasTracker`: median of last 20 real fills per route, ≥3 samples, clamped 0.5–1.5x | e2e: `eth_estimateGas` 584,862 vs real 534,369 (9% high) |
| §2.2 all-in tip share, §2.6 cap unchecked trades | implemented in `bidding.ts`, **off by default** (see proposals) | |
| §1 track rivals | `src/config/registry/rivals.ts` (filled by the Phase 5 race meter) | |

**Proposed, waiting for your OK** (§0: no tip/gas/speed changes without approval). Numbers use the e2e fork: ETH ≈ $1,450, Base base fee ≈ 0.005 gwei.

1. `PRICE_CHECK_TOLERANCE_BPS=10`. A lost race pays our tip on every gas unit it burns. At the 5 gwei cap that is ≈ $3.47 per lost race without the check vs ≈ $0.29 with it. Risk: an unrelated swap that moves the pool more than 0.1% cancels a trade that might still have paid.
2. `USE_MEASURED_GAS=true`. Same dollars, ~9% more gwei per gas, so we win more ties against bots paying the same.
3. `TIP_MODE=all-in`. On Base the base fee is ~$0.01 per trade, so it only matters on small gaps: on a $0.05 gap at 50% we'd pay $0.025 instead of $0.03 (50% instead of 60% of gross). On $5+ gaps there's no visible difference.
4. `UNCHECKED_MAX_PRIORITY_FEE_GWEI`: pick the value once the race meter shows what normal winning bids look like on Base.
5. Two trades in flight per chain instead of one (§4.6). Faster, but a stuck first tx then blocks a second one. I'd do it with the Phase 4 watcher, which sees blocks in real time.
6. KMS vs local key: KMS keeps the key off the box but adds a network call to every send (typically 10–30 ms in the same AWS region; not measured here). On 200 ms Base blocks that's a real cost. Your call.

**Phase 4/5** (need the live watcher or race data): several WebSocket feeds with first-copy-wins and gap replay, re-pricing only changed pools, pool-move triggers, quota budgets, per-pair contested/quiet and per-rival bidding, tip tiers (floor / mid / big gap, day/night), sizing big gaps by golden-section search, race meter, trade ledger, missed-gap records, 30 s status line, head-lag check, daily Telegram summary, self-refilling gas wallet, heartbeat.

**Adapted rather than copied**

- *Packed calldata*: Base L1 data fee measured at ~1.5e-9 ETH per trade, so packing saves nothing worth losing the signer's ability to decode. Re-check on any chain where L1 fees are material.
- *Flash through the trading pool*: a v3 pool `flash` charges the pool fee; v4's PoolManager lends at zero fee and is first in the waterfall, and when the first hop is a v4 pool the loan never leaves the PoolManager. That is the lean path here.
- *Retired-address list on chain*: kept in the registry and enforced by both the engine and the signer, plus `setPaused` on the old contract. An on-chain list would only be read by our own bot, so it adds gas without adding protection.
- *Tip floor of "a few hundred gwei"*: that was Celo. Base tips are far lower; the floor will come from race-meter data.

## Design notes from Phase 1

- **Base block time:** measured on-chain at 200 ms over 20k blocks. Arbitrum's target is 250 ms; measured average is about 290 ms because idle blocks are skipped. Head tracking uses `newHeads`/`logs` and `latest`, not Flashblocks.
- **Yield tokens on L2s are not ERC-4626 vaults.** `sUSDe`, `wstETH`, `weETH` and `sUSDS` on Base and Arbitrum are bridged ERC-20s with no `asset()` or `redeem()`. The registry marks them `yield-bridged`, so they trade on DEXes only. The executable 4626 venues are the MetaMorpho vaults on Base (Moonwell, Spark, Gauntlet, Steakhouse, Re7) and the Fluid fTokens on Base and Arbitrum.
- **Slipstream has two live CL factories on Base.** Both are allowlisted. The legacy router and quoter are bound to the first one.
- **Deny by default.** A token or venue that isn't in the registry doesn't exist for the engine, the signer or the executor. Fee-on-transfer and rebasing tokens can't be expressed in `TokenInfo`.
- **Two env files, two trust domains.** `.env` (engine) never contains keys, and `loadEngineEnv()` throws if it sees one. `.env.signer` is read only by the signer daemon. `DRY_RUN` defaults to `true`.
- **Ordering models differ.** Base and OP order by priority fee within a private sequencer mempool. Arbitrum is FCFS with a Timeboost express lane. Polygon and Avalanche have public mempools. The broadcaster (Phase 3) picks its bidding policy from `ordering`.
