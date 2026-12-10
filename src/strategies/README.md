# strategies/ — Phases 4–5

Artemis-style `Collector → Strategy → Executor`. Each strategy consumes normalized snapshots and emits typed
`ExecutionPlan`s (strategyId + payload) for the broadcaster: crossDex, triangular, erc4626, v4HookSnipe, liquidation, intentHedge.
