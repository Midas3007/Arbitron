# core/ — Phase 3

- `txBroadcaster.ts`: per-chain nonce manager behind a mutex queue (all workers share it), EIP-1559 bidding capped at
  `PRIORITY_FEE_MAX_PROFIT_SHARE_BPS` of expected profit, gas-bump replacement / cancellation, private-endpoint submission,
  `DRY_RUN` short-circuit after simulation.
- `gas.ts`: L2 execution gas + L1 data fee (`GasPriceOracle.getL1Fee` on OP-stack, `NodeInterface.gasEstimateL1Component` on Arbitrum).
- `circuitBreaker.ts`: rolling revert rate, daily gas/drawdown caps, profit sanity ceiling.
