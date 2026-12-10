# signer/ — Phase 3

A separate, minimal process (own OS user, own `.env.signer`, `chmod 600`) listening on a Unix domain socket (mode 0660).
It holds the only signing credential. The engine talks to it through `client.ts` and never sees key material.

| file | role |
|---|---|
| `signerDaemon.ts` | socket server, audit log of every decision, stale-socket handling |
| `validator.ts` | independent calldata decoding and policy checks; signature budget |
| `backends.ts` | `EnvKeySigner` (dev/anvil only) and `KmsSigner` (AWS KMS secp256k1) |
| `protocol.ts` | newline-delimited JSON, 64 KiB frame cap; only `ping`, `address`, `sign` |
| `env.ts` | config, read from the secrets file only (not `process.env`); refuses group/world-readable files |
| `client.ts` | engine-side client: request ids, timeouts, reconnect |

Checks before signing an `execute()`:

1. `chainId` is configured and `to` is that chain's executor
2. `value == 0`; gas, tip and max fee under the caps; tip ≤ max fee
3. calldata decodes as `execute(uint8,bytes)`; `minProfit > 0` and `< flashAmount`; deadline in `(now, now + 120 s]`
4. flash token, every hop token and liquidation collateral are in the registry; the engine's claimed symbol/decimals match it
5. every venue key is allowlisted for its venue kind; Curve/4626 pools are in `directPools`; v4 hooks are zero or allowlisted
6. strategy shape (2-hop cross-DEX, 3 distinct tokens for triangular, 4626 leg present, liquidation params consistent)
7. rate limit per minute and at most N signatures per (chain, nonce)

The only other thing it signs is a cancel: a zero-value, empty-calldata self-transfer with gas ≤ 100k.
