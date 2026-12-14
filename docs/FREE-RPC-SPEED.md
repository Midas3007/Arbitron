# Running Arbitron Fast on Free RPCs (No Paid Node Required)

You do **not** need a paid RPC subscription to land paying arbitrage gaps. What actually decides whether you win on free infrastructure is:

1. **Seeing swaps before blocks land (Arbitrum)** — Arbitrum's official sequencer feed (`wss://arb1-feed.arbitrum.io/feed`) is **100% free** and pushes transactions 100–350 ms before any RPC publishes the block. With `LocalSwapDecoder`, Arbitron decodes standard Uniswap V2/V3/V4, SwapRouter, Universal Router, Pancake, Sushi, and Camelot swaps **locally in <0.2 ms with zero RPC calls** (no `eth_simulateV1` needed).
2. **Eliminating hot-path RPC round trips** — `TxBroadcaster` now reads `baseFee`, `blockNumber`, wallet balance, `slot0` price checks, and OP Stack L1 data fees from in-memory caches instead of making 4–6 sequential RPC calls per trade, and `NonceManager` pre-warms the nonce at startup.
3. **Never sharing one free RPC between trading and background polling** — passing 2–4 free HTTP RPCs splits traffic automatically: `hotClient` latency-ranks them for trading/simulation, while `bgClient` rotates secondary endpoints first for reconcile, `RaceMeter`, price refreshes, and liquidations.
4. **Submitting straight to the sequencer** — `publicTxUrls` automatically fans out `eth_sendRawTransaction` to the chain's official free sequencer RPC (`https://arb1.arbitrum.io/rpc`, `https://mainnet.base.org`, `https://mainnet.optimism.io`) in parallel with your configured endpoints.
5. **Capturing less-contested non-hub & V4 gaps** — 2-hop cross-DEX loops now start from **all** allowlisted flash-loanable tokens (e.g. `WBTC/cbBTC`, `WBTC/EVA`, `wstETH/weETH`, `DAI/USDC.e`), and Uniswap V4 native-ETH swaps are decoded and flagged directly on the sequencer feed.

---

## Recommended Zero-Cost Environment Config

### 1. Arbitrum (Best Zero-Cost Edge — Free Sequencer Feed + Local Zero-RPC Prediction)

```bash
ENABLED_CHAINS=arbitrum

# List 3-4 free HTTP RPCs (comma-separated). Hot path auto-ranks fastest;
# background tasks rotate secondary RPCs so rate limits never block a trade.
ARBITRUM_HTTP_RPC_URLS=https://arb1.arbitrum.io/rpc,https://arbitrum-one-rpc.publicnode.com,https://1rpc.io/arb,https://arbitrum.drpc.org

# List 2 free WebSockets: ws0 feeds ChainWatcher; secondary WS feeds RaceMeter/oracle logs.
ARBITRUM_WS_RPC_URLS=wss://arbitrum-one-rpc.publicnode.com,wss://arbitrum.drpc.org

# Official FREE Arbitrum sequencer feed (100-350 ms ahead of blocks)
ARBITRUM_SEQUENCER_FEED_URL=wss://arb1-feed.arbitrum.io/feed
ARBITRUM_FEED_TRADING=true

# Pure zero-RPC local swap prediction (never calls eth_simulateV1 on free RPCs)
FEED_LOCAL_ONLY=true

# Skip eth_call simulation on high-confidence opportunities (protected by on-chain minProfit
# + PriceCheck + daily revert cap)
FEED_FAST_SEND=true
FEED_FAST_MAX_REVERT_USD_PER_DAY=0.50

# Optional: also fast-send on block-triggered gaps and V4/mixed routes under the same daily revert cap
FAST_SEND_BLOCK=true
FAST_SEND_ALLOW_UNCHECKED=true

# Arbitrum gas is ~$0.01/tx; $0.10 catches high-frequency small paying gaps rivals ignore
MIN_PROFIT_USD=0.10

# Optional: if using only 1 free WS URL, set false to save WebSocket quota
RACE_SWAP_STREAM=false
```

### 2. Base (Low-Latency Free Multi-RPC + Cached L1 Fee + Fast-Send)

```bash
ENABLED_CHAINS=base

BASE_HTTP_RPC_URLS=https://mainnet.base.org,https://base-rpc.publicnode.com,https://1rpc.io/base,https://base.drpc.org
BASE_WS_RPC_URLS=wss://base-rpc.publicnode.com,wss://base.drpc.org

# Fast-send skips the 80-250 ms eth_call round trip on free RPCs; on-chain minProfit
# and PriceCheck keep reverts safe and capped by FEED_FAST_MAX_REVERT_USD_PER_DAY
FEED_FAST_SEND=true
FAST_SEND_BLOCK=true
FAST_SEND_ALLOW_UNCHECKED=true
FEED_FAST_MAX_REVERT_USD_PER_DAY=0.50

# Base gas is ~$0.005-$0.02/tx
MIN_PROFIT_USD=0.10
RACE_SWAP_STREAM=false
```

---

## Hosting Tip (Zero Extra RPC Cost)

Deploy your container in **US East (`us-east-1` / Virginia)** — both Arbitrum's sequencer (`arb1-feed.arbitrum.io`, `arb1.arbitrum.io`) and Base's sequencer (`mainnet.base.org`) sit in US East. Moving from EU/US-West to US East cuts 70–150 ms off every feed frame and transaction send for free.
