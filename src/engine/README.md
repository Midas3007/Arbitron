# engine/ — Phase 4

- `cycles.ts`: lists every 2-hop (CROSS_DEX) and 3-hop (TRIANGULAR) loop that starts and ends at a flash-loanable token, indexed by pool. This replaces the spec's SPFA. With about 150 pools the loop set is small and fixed, so checking the loops touched by an update is exact and takes well under 1 ms.
- `sizing.ts`: golden-section search on the exact output of the loop, using the local V2/V3/V4 math in `src/venues/math`. When the loaded ticks can't price a size, it shrinks the search range instead of guessing.
- `flash.ts`: zero-fee flash sources (V4 PoolManager, Balancer V2/V3) and their live balances. Prefers V4 when the route uses V4, and uses native ETH for WETH.
- `engine.ts`: spot-rate screen, then exact sizing. `Net = output − input − gas (L2 + L1 data)` in USD. Rejects below `MIN_PROFIT_USD` or above the sanity ceiling. Submits non-overlapping routes, once per route per block.
