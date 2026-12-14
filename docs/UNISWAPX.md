# UniswapX filling: findings (14 Dec 2026)

## Built and tested (not deployed)
- `contracts/src/UniswapXFiller.sol`: fills a UniswapX order and makes the other side in on-chain
  pools in one transaction. Same `execute()` / `Executed` interface as UnifiedExecutor, so the bot's
  simulation, gas floor, bidding and signer would handle it unchanged. Reads token and venue
  allowlists from the executor. No float: profit goes to the owner in the same transaction.
- Fork test (`contracts/test/uniswapx-fork`): SDK-signed V3 orders through the live Arbitrum
  reactor `0xB274d5F4b833b61B340b654d600A864fB604a87c` and the live WETH/USDC 0.05% pool:
  ERC-20 output, native-ETH output, unprofitable order reverts, non-operator rejected. Gas 338k-410k.
- Unit tests: `contracts/test/UniswapXFiller.unit.t.sol` (10).

## Why it isn't live
Read from Uniswap's public orders API (`api.uniswap.org/v2/orders`), 14 Dec 2026:
- Arbitrum: ~5 real orders an hour (50 filled in 10.4 h). **All 50 had an exclusive filler and were
  filled before the open (decay) period began.** Four market-making firms took them all.
- The "expired" orders are test orders (1e-6 USDC in, zero minimum out), not missed trades.
- Base: same picture, 0 of the last 50 reached the open period (50 in 2.5 h).
- So a public filler gets nothing. Orders go to the exclusive filler chosen in Uniswap's off-chain
  RFQ auction.

## What would make it live
Become a UniswapX RFQ quoter: Uniswap sends quote requests to registered quoters; the winner
becomes the exclusive filler. That needs an application to Uniswap Labs and a quote server that
answers fast with prices from our pool state. The filler contract above is what would fill the
orders we win. The 0x free tier has no RFQ makers; Bebop keys are by request and a contract taker
was not accepted without one.
