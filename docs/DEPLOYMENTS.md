# Deployments

## Current: UnifiedExecutor with Morpho, Camelot, Ramses and SushiSwap (deployed 2026-12-13)

Deployed from a one-off deploy wallet (`0x839a953444193eDC3522a25E358b391129a0e33c`) at commit
a9e91e5. Ownership went to the owner wallet in one step (`handOverFromDeployer`), so there was
nothing to accept; checked on chain: owner = owner wallet, no pending owner, operator set, not paused.
The deploy wallet's key has been destroyed; it has no role in the contract. Deploy cost: ~0.00013 ETH
on Arbitrum, ~0.00004 ETH on Base; the rest went back to the owner wallet.

| Chain | Executor | Owner (profit) | Execution wallet (operator) | Gas refill below / to | Morpho |
|---|---|---|---|---|---|
| Base (8453) | `0x27e6F69C66AEC1295F4Cbcc2A0d841b5C1f6844c` | `0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87` | `0xcfC2153becD980dd995278F3555f97Dd1F2a85C7` | 0.0012 / 0.004 ETH | `0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb` |
| Arbitrum (42161) | `0x27e6F69C66AEC1295F4Cbcc2A0d841b5C1f6844c` | `0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87` | `0xcfC2153becD980dd995278F3555f97Dd1F2a85C7` | 0.0012 / 0.004 ETH | `0x6c247b1F6182318877311737BaC0844bAa518F5e` |

The bot uses it once Railway's `BASE_EXECUTOR_ADDRESS` and `ARBITRUM_EXECUTOR_ADDRESS` point at it
(see `docs/REDEPLOY-2026-12.md` step 3). Then the old one below is drained and retired (step 4).

## Previous (to retire after the switch)

UnifiedExecutor, deployed 2026-12-11 from a one-off deploy wallet
(`0x8221B235C5424f55F4D204Aaa04Dbf8E924A19D9`), ownership handed to the owner wallet, which accepted it on both chains (2026-12-11). The deploy wallet's
key has been destroyed; it has no role in the contract.

| Chain | Executor | Owner (profit) | Execution wallet (operator) | Gas refill below / to |
|---|---|---|---|---|
| Base (8453) | `0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade` | `0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87` | `0xcfC2153becD980dd995278F3555f97Dd1F2a85C7` | 0.0012 / 0.004 ETH |
| Arbitrum (42161) | `0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade` | `0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87` | `0xcfC2153becD980dd995278F3555f97Dd1F2a85C7` | 0.0012 / 0.004 ETH |

Same address on both chains (same deploy wallet, same nonce). Deploy cost: ~0.000039 ETH on Base,
~0.000124 ETH on Arbitrum; the rest of the deploy wallet's ETH was returned to the owner.
