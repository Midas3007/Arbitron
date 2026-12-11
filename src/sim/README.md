# sim/

Every transaction is simulated against `latest` right before signing. A reverting or unprofitable simulation never
reaches the signer.

| Backend (`SIM_BACKEND`) | What it does |
|---|---|
| `eth_call` (default) | One `eth_call` of `execute()` from the execution wallet gives the exact profit; `eth_estimateGas` in parallel gives the gas (on Arbitrum including the L1 part). |
| `revm` | Asks a local revm sidecar over `REVM_SIDECAR_SOCKET` (protocol in `revmSidecar.ts`). Saves the node round trip (typically 50-150 ms). Any timeout (150 ms), error, malformed answer or answer from a block older than the head falls back to `eth_call` for that request. Never used on Arbitrum, whose L1 cost lives in gas a local EVM can't see. |

The sidecar program itself is not in this repo: it's only worth running next to a node you control. Without it,
`SIM_BACKEND=revm` behaves exactly like `eth_call`.
