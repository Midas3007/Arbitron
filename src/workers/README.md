# workers/ — Phase 5

`liquidationWorker.ts`: Miner (indexes Aave V3 borrowers from events) + Sentry (watches Chainlink/Pyth updates, recomputes
Health Factor locally, fires `liquidationCall` + atomic collateral swap when HF < 1).
