# signer/ — Phase 3

`signerDaemon.ts` is a separate, minimal process (own OS user, own `.env.signer`) listening on a Unix domain socket.
It holds the only signing credential (KMS preferred). Before signing it independently decodes the calldata and checks:

1. `to` is an allowlisted UnifiedExecutor for that chainId
2. `value == 0` unless explicitly allowlisted
3. decoded `minProfit > 0`; every token/venue in the payload is in the registry with matching decimals
4. gas limit / fee caps / rate limit

The engine never imports anything from here except the IPC client type.
