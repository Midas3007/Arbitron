# UniswapXFiller fork test

Fills real UniswapX V3 Dutch orders (built and signed with Uniswap's own SDK) through the live
V3 reactor and the live Uniswap V3 WETH/USDC pool, on an anvil fork of Arbitrum. Kept apart from
the bot's dependencies (the SDK pulls in ethers v5).

```bash
forge build                                    # from the repo root
anvil --fork-url https://arb1.arbitrum.io/rpc --port 8600 &
cd contracts/test/uniswapx-fork && npm install && npm test
```

Cases: WETH -> USDC (profit to owner in USDC), USDC -> native ETH (profit in WETH), an unprofitable
order (reverts), a non-operator call (rejected). Last run 14 Dec 2026: all passed; gas 338k-410k.
