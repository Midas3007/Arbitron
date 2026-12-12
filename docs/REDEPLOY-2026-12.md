# Redeploy for Morpho, Camelot and Ramses (prepared 12 Dec 2026)

Everything below runs on your computer, from the owner wallet. Nothing here has been sent. The
new executor gets all venues and tokens it needs at deploy time (SushiSwap, Camelot V2/V3,
Ramses V3 and Morpho included), so there are no separate `setVenue` calls.

Addresses used below (from `docs/DEPLOYMENTS.md`):

| | Address |
|---|---|
| Owner wallet (profit) | `0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87` |
| Execution wallet (operator) | `0xcfC2153becD980dd995278F3555f97Dd1F2a85C7` |
| Old executor, both chains | `0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade` |

Costs: the two deploys cost about $0.15 on Base and $0.40 on Arbitrum in gas, paid by the owner
wallet, which needs a little ETH on each chain. The pause and withdraw calls cost a few cents each.

## 1. Check the branch (about 10 minutes, nothing sent)

```bash
git fetch origin
git checkout claude/todo-15dec-builds
git submodule update --init --recursive
npm ci
npm test
npm run forge:build          # UnifiedExecutor must show under 24,576 bytes (expected 24,077)
npm run forge:test
ARBITRUM_FORK_RPC_URL=https://arb1.arbitrum.io/rpc npm run forge:test:fork
npm run verify:registry
```

Stop here and send me the output if any of these fail. `verify:registry` also checks Camelot V3's
fee words; a FAIL there means Camelot V3 stays off until I fix it.

## 2. Deploy the new executor on both chains (owner wallet)

`--interactive` asks for the owner wallet's private key in the terminal for this one run; it is not
saved. With a Ledger, use `--ledger` instead. The top-up levels match today's (0.0012 / 0.004 ETH).

```bash
CHAIN=base OWNER_ADDRESS=0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87 EXECUTION_WALLET=0xcfC2153becD980dd995278F3555f97Dd1F2a85C7 TOPUP_BELOW_WEI=1200000000000000 TOPUP_TO_WEI=4000000000000000 BASE_FORK_RPC_URL=https://mainnet.base.org forge script contracts/script/Deploy.s.sol --rpc-url base --broadcast --interactive
```

```bash
CHAIN=arbitrum OWNER_ADDRESS=0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87 EXECUTION_WALLET=0xcfC2153becD980dd995278F3555f97Dd1F2a85C7 TOPUP_BELOW_WEI=1200000000000000 TOPUP_TO_WEI=4000000000000000 ARBITRUM_FORK_RPC_URL=https://arb1.arbitrum.io/rpc forge script contracts/script/Deploy.s.sol --rpc-url arbitrum --broadcast --interactive
```

Each run prints `UnifiedExecutor: 0x...`. Because the owner wallet deploys, there is nothing to
accept afterwards. Send me both addresses.

## 3. Point the bot at the new executors (Railway)

In Railway, set these variables, then merge `claude/todo-15dec-builds` into
`claude/trusting-shannon-t866bv`. Railway restarts once for each change; doing both within a minute
or two is fine.

```
BASE_EXECUTOR_ADDRESS=<new Base executor>
ARBITRUM_EXECUTOR_ADDRESS=<new Arbitrum executor>
ARBITRUM_SEQUENCER_FEED_URL=wss://arb1-feed.arbitrum.io/feed
STRATEGY_MORPHO_LIQUIDATION=false
ARBITRUM_FEED_TRADING=false
```

Morpho stays off until we've looked at `/status` for a few days (TODO §2.5). The feed URL only
measures. Leave every new `TIP_*` setting empty.

Within a minute of the restart, Railway's logs should not contain "not allowed on the executor yet", and `/status` should answer as before.

## 4. Retire the old executor (owner wallet)

Only after step 3 is live and the logs look clean. This prints the exact pause and withdraw
calls for whatever the old executor still holds:

```bash
npx tsx scripts/drain-executor.ts base 0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade 0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87
npx tsx scripts/drain-executor.ts arbitrum 0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade 0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87
```

Send the printed `cast send` lines. The script refuses to print anything if the old executor's owner
isn't your owner wallet.

Then I add the old address to `src/config/registry/retired.ts` and the new ones to
`docs/DEPLOYMENTS.md`. The bot then refuses to start if any setting still points at the old one.

## 5. New tokens (owner wallet, after their checks)

```bash
npm run check:candidates
```

Send me the PASS/FAIL table. For the tokens we keep, this prints the one `setTokens` call per chain:

```bash
ARBITRUM_EXECUTOR_ADDRESS=<new Arbitrum executor> npx tsx scripts/owner-calls.ts arbitrum tokens LINK,AAVE,GMX
BASE_EXECUTOR_ADDRESS=<new Base executor> npx tsx scripts/owner-calls.ts base tokens EURC,VIRTUAL
```

(The symbols above are examples; use the ones that pass.) After you send them, I move those tokens
into the engine's token list and the bot starts routing through them on its next restart.
