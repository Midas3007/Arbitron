# Deployments

## Current: UnifiedExecutor with 4-hop loops and FX tokens (deployed 2026-12-14)

Adds 4-hop loops (A→B→C→D→A, distinct tokens) to the TRIANGULAR strategy; allowlists add MXNB
(Arbitrum), EURC, cNGN, ZARP and the Aero Slipstream factory `0x9CB220581b91b0C83223012FE69688b92aD07a76` (Base).
Deployed from a one-off deploy wallet (`0x80D312b426435D06649d29A23b4ee593F6050870`) at commit
c15206e, ownership handed to the owner wallet in one step (`handOverFromDeployer`). Checked on chain:
owner = owner wallet, operator set (deploy wallet is not an operator), not paused, gas refill
0.0012 / 0.004 ETH, code size 24,276 bytes, the 4-hop shape probe accepts, new tokens allowed.
The deploy wallet's key has been destroyed. Deploy cost: ~0.00013 ETH on Arbitrum, ~0.00004 ETH on
Base; the rest went back to the owner wallet (Arbitrum tx `0xf563a0c8…c19e`, Base tx `0x8a27b316…da86`).

| Chain | Executor | Owner (profit) | Execution wallet (operator) | Gas refill below / to |
|---|---|---|---|---|
| Base (8453) | `0x72765a54A13D1c964A82Bd2424Ec080CBE072DE3` | `0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87` | `0xcfC2153becD980dd995278F3555f97Dd1F2a85C7` | 0.0012 / 0.004 ETH |
| Arbitrum (42161) | `0x72765a54A13D1c964A82Bd2424Ec080CBE072DE3` | `0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87` | `0xcfC2153becD980dd995278F3555f97Dd1F2a85C7` | 0.0012 / 0.004 ETH |

The bot uses it once Railway's `ARBITRUM_EXECUTOR_ADDRESS` and `BASE_EXECUTOR_ADDRESS` point at it.
Then the previous one below is paused, drained and added to `src/config/registry/retired.ts`.

## Previous (to retire after the switch): UnifiedExecutor with Morpho, Camelot, Ramses and SushiSwap (deployed 2026-12-13)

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

## Older (to retire)

UnifiedExecutor, deployed 2026-12-11 from a one-off deploy wallet
(`0x8221B235C5424f55F4D204Aaa04Dbf8E924A19D9`), ownership handed to the owner wallet, which accepted it on both chains (2026-12-11). The deploy wallet's
key has been destroyed; it has no role in the contract.

| Chain | Executor | Owner (profit) | Execution wallet (operator) | Gas refill below / to |
|---|---|---|---|---|
| Base (8453) | `0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade` | `0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87` | `0xcfC2153becD980dd995278F3555f97Dd1F2a85C7` | 0.0012 / 0.004 ETH |
| Arbitrum (42161) | `0xE0e6B244958AE4829b35C9f6f5Fa3B5f1F200Ade` | `0x44CC2e993512Ea79B84eaF48B19129b9dcDeAb87` | `0xcfC2153becD980dd995278F3555f97Dd1F2a85C7` | 0.0012 / 0.004 ETH |

Same address on both chains (same deploy wallet, same nonce). Deploy cost: ~0.000039 ETH on Base,
~0.000124 ETH on Arbitrum; the rest of the deploy wallet's ETH was returned to the owner.
