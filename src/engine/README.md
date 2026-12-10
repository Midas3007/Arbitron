# engine/ — Phase 4

- Token graph with edge weight `-ln(spot · (1 − fee))`; incremental SPFA from nodes touched in the latest block.
- Exact sizing (golden-section / ternary search) only on negative cycles, against local tick-crossing math.
- `Net = Final Output Value − Initial Capital − (L2 gas + L1 data fee + flash fee + swap fees)`.
- Hard rejections: below `MIN_PROFIT_USD`, expired/stale, thin liquidity, slippage cap, incomplete route, failed pre-flight sim, sanity ceiling.
