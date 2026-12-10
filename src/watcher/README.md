# watcher/ — Phase 4

- `stateReader.ts`: discovers pools (CREATE2 / factory lookups, V4 hookless tiers) and reads their state with Multicall3 `aggregate3`. An RPC failure throws; a contract revert is a per-call failure. So a flaky node can never be mistaken for an empty pool.
- `universe.ts`: picks the pools to watch (depth filter, cap), and prices tokens from the Aave oracle, then from the deepest pool to an already-priced token.
- `feeds.ts`: `WsFeed` (`newHeads` + `logs`, backoff 250 ms → 10 s, quiet-socket watchdog) and `PollFeed` (HTTP). `getLogsChunked` splits address lists to suit each provider's limit.
- `chainWatcher.ts`: merges all feeds and dedupes by block hash or log id. It applies V2 `Sync` and CL `Swap` events in place. Anything else (mint/burn, removed logs, a swap near the edge of the loaded ticks) triggers a re-read of that pool at the current head. It handles reorgs by re-reading pools touched within `reorgSafetyDepth`, back-fills on reconnect, and reconciles everything every `RECONCILE_MS`.

A pool is tradeable only when `isFresh`: it has state, isn't dirty, and the head is younger than `maxHeadAgeMs`.
