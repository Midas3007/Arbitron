# watcher/ — Phase 4

Hybrid transport: WS `newHeads` + `logs` for live updates, HTTP + Multicall3 for bootstrap and recovery.
Tracks head number/timestamp, detects stale heads and dead sockets, reconnects with exponential backoff, back-fills
gaps with `eth_getLogs`, and keeps `reorgSafetyDepth` blocks of state snapshots for rollback.
Freshness gate: a snapshot reaches the engine only when complete, reconciled and younger than `maxHeadAgeMs`.

Normalized quote: `{ venue, tokenIn, tokenOut, inputAmount, expectedOutputAmount, blockNumber, timestampMs, expiresAtMs }`.
