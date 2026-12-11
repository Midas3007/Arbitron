# workers/

## liquidationWorker.ts (Aave V3)

On by default (`STRATEGY_LIQUIDATION=true`; set it to `false` to turn liquidations off).

**Miner.** Builds the list of Aave borrowers from the pool's Borrow / Supply / Repay / Withdraw events, going back
`LIQ_LOOKBACK_BLOCKS` on first start (free nodes keep about 10 days of logs), then only new blocks. The list is cached
in `$CB_STATE_DIR/aave-borrowers-<chain>.json`, so restarts are quick. If a node refuses the block span, it halves the
span until accepted.

**Sentry.** Reads every borrower's health factor from the pool (`getUserAccountData`, batched, at most 2 requests in
flight so it never crowds out trading reads). Everyone is re-read every `LIQ_SWEEP_MS`; borrowers under `LIQ_HOT_HF`
every `LIQ_HOT_SWEEP_MS`, **and immediately whenever a Chainlink price feed updates** (one chain-wide WebSocket
subscription to `AnswerUpdated`). Borrowers with no debt are dropped until they borrow again. A borrower is never
tried twice at once, and one with no profitable plan (usually dust) is re-priced every 15 s, or sooner if their health
factor falls another 1%.

**Plan.** For a health factor under 1, the worker picks the most profitable of the borrower's top 2 debts x top 2
collaterals:

- close factor exactly as Aave's LiquidationLogic applies it: the whole reserve debt, unless this
  collateral and this debt are both >= $2,000 and HF > 0.95; then at most 50% of the user's *total*
  debt. Partial liquidations that would leave under $1,000 of debt or collateral are skipped (Aave
  reverts them as dust). The flash loan and `debtToCover` are the planned amount + 0.01%, so interest
  accrued before the block can't leave a dust remainder on a full liquidation.
- up to 5 borrowers are built in parallel per sweep
- collateral received = covered debt x (1 + bonus), minus the protocol's share of the bonus, capped by what the
  borrower holds
- swap that collateral back to the debt token through our own fresh pools (direct or one hop), exact local math
- flash-borrow the debt token from a free source only (Uniswap V4 / Balancer), never from Aave itself
- capped by `MAX_TRADE_USD` and by the free flash liquidity

The plan goes to the same broadcaster as arbitrage: simulated, checked by the circuit breaker (including the 10%
"too good to be true" ceiling), signed by the isolated signer. Profit goes to the owner in the same transaction.

**Proven.** `npm run e2e:liquidation`: on a Base fork, a borrower pushed to HF 0.995 is found from nothing but their
address, liquidated (50% close factor), and the owner receives $1,047.13 against an estimate of $1,047.12, with zero
balance left in the executor. `E2E_TARGET_HF=0.93 npm run e2e:liquidation` tests the full (100%) path:
the whole debt is repaid, nothing left behind.

**Known limits.** After a price update the health factors are re-read from the pool (one batched call), not
recomputed locally, so the reaction is about one block plus one round trip. Without a WebSocket URL it falls back to
the `LIQ_HOT_SWEEP_MS` (1 s) timer. Fast specialised liquidators will win many of the contested ones;
this catches the rest. The borrower index only covers what the node's log history allows (about 10 days on free
nodes) unless `LIQ_LOGS_RPC_URL` points at a deeper one.
