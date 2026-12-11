# Deployments

UnifiedExecutor, deployed 2026-12-11 from a one-off deploy wallet
(`0x8221B235C5424f55F4D204Aaa04Dbf8E924A19D9`), ownership handed to the owner wallet (two-step: the owner
must call `acceptOwnership()` on each chain before live trading; the bot refuses to trade until then).

| Chain | Executor | Owner (profit) | Execution wallet (operator) | Gas refill below / to |
|---|---|---|---|---|
| Base (8453) | `0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade` | `0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87` | `0xcfC2153becD980dd995278F3555f97Dd1F2a85C7` | 0.0012 / 0.004 ETH |
| Arbitrum (42161) | `0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade` | `0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87` | `0xcfC2153becD980dd995278F3555f97Dd1F2a85C7` | 0.0012 / 0.004 ETH |

Same address on both chains (same deploy wallet, same nonce). Deploy cost: ~0.000039 ETH on Base,
~0.000124 ETH on Arbitrum; the rest of the deploy wallet's ETH was returned to the owner.
