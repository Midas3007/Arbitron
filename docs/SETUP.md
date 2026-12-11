# Setting up Arbitron (beginner guide)

This guide gets the bot running on Railway, first in **watch-only** mode (it looks for trades and logs them, but spends nothing). Then it moves to **dry-run** and, only when you decide to, **live**.

No coding is needed. You will copy and paste a few values and click through two websites.

> **Money warning.** Arbitrage is a race against other bots. Nothing here guarantees profit. The safety rails (profit floor, gas caps, circuit breakers, kill switch) limit losses to gas, but gas is still real money. Start small.

---

## 0. What you need

| Thing | Cost | Why |
|---|---|---|
| A GitHub account with this repo | free | Railway builds the bot from it |
| A Railway account | paid by usage (see railway.com/pricing) | runs the bot 24/7 |
| Two crypto wallets (e.g. MetaMask) | free | see step 1 |
| A little ETH on Base and on Arbitrum | about $6 per chain in the execution wallet, $1 per chain in the owner wallet | pays gas; trades themselves use free flash loans, and the contract refills the gas wallet from profit |
| An RPC account (Alchemy, QuickNode or dRPC) | free tier | **optional**, faster than the public node |

### Do I need any API keys?

**No. The bot runs with zero API keys.**

- **Blockchain connection (RPC).** The free public node `publicnode.com` needs no account. It was tested with this bot: it sees new blocks about 0.15 s after they happen and its data matched the chain exactly. A free-tier key from Alchemy, QuickNode or dRPC is **recommended but optional**. A private node usually answers faster and doesn't throttle you, and in a race a few milliseconds decide who wins the trade. Put your own key first in the list and keep publicnode as the backup.
- **Prices.** These are read on-chain from the Aave price oracle and from the pools themselves, so there's no price API.
- **Telegram.** Optional, free. Sends trade alerts, warnings and a daily summary to your phone, plus a small control panel (see "Optional: alerts on your phone" below). From chat you can only read numbers and pause / resume live sending; nothing in chat can move money or change a setting.

---

## 1. Make two wallets

You need two different accounts. In MetaMask: *Add account* to create a new one.

1. **Owner wallet.** This is your main or "cold" wallet. **All profit is sent here** after every trade. Its private key never goes on Railway.
2. **Execution wallet (the "hot" wallet).** Make a brand-new account used only by the bot. It signs trades and pays gas, so keep only a small amount of ETH in it. If it were ever leaked, the attacker could only waste that gas money: the contract only lets it trade, and profit always goes to the owner.

Send a small amount of ETH **on the Base network** to the execution wallet.

Write down both addresses (they start with `0x`). Those are public and safe to share.

---

## 2. Deploy the contract (once per chain)

The bot trades through its own small contract, one on Base and one on Arbitrum. You deploy each once, from your own computer, with the **same owner wallet and the same execution wallet** on both chains. Profits on both chains go to that one owner address.

1. Install Foundry. On Mac or Linux, open a terminal and run the command below. On Windows, use WSL. Then close and reopen the terminal and run `foundryup`.

```bash
curl -L https://foundry.paradigm.xyz | bash
```

2. Download the repo and its contract libraries:

```bash
git clone --recurse-submodules https://github.com/Midas3007/Arbitron.git
```

```bash
cd Arbitron
```

3. Deploy from the **owner wallet**. Replace the two addresses with yours. The `--interactive` flag asks for the owner wallet's private key in the terminal. It is used for this one transaction and is not saved anywhere. With a Ledger, use `--ledger` instead.

```bash
CHAIN=base OWNER_ADDRESS=0xYourOwnerWallet EXECUTION_WALLET=0xYourExecutionWallet BASE_FORK_RPC_URL=https://base-rpc.publicnode.com forge script contracts/script/Deploy.s.sol --rpc-url base --broadcast --interactive
```

Then the same for Arbitrum (same two addresses):

```bash
CHAIN=arbitrum OWNER_ADDRESS=0xYourOwnerWallet EXECUTION_WALLET=0xYourExecutionWallet ARBITRUM_FORK_RPC_URL=https://arb1.arbitrum.io/rpc forge script contracts/script/Deploy.s.sol --rpc-url arbitrum --broadcast --interactive
```

4. Each run prints `UnifiedExecutor: 0x...`. That is the **executor address** for that chain. Save both, labelled Base and Arbitrum (they can be the same address if the same wallet deployed both).

The owner wallet needs a little ETH **on each chain** to deploy (well under $1 each), and the execution wallet needs gas ETH **on each chain** to trade. ETH on Base can't pay for Arbitrum gas: bridge or withdraw some to each.

Deploying costs a small amount of gas from the owner wallet: about $0.15 on Base and $0.40 on Arbitrum (December 2026). Because the owner deployed it, there is nothing to "accept" afterwards.

### If someone else deployed it for you: accept ownership

When a different wallet deploys, ownership is only *offered* to your owner wallet. Until you accept it, profit would go to the deploying wallet, so the bot **refuses to trade live** until you do. Do this once per chain, from the **owner wallet** in MetaMask:

1. MetaMask *Settings*, then *Advanced*, and turn on **Show hex data**.
2. Pick the right network (Base, then Arbitrum), then *Send* to the **executor address** for that chain.
3. Amount **0**. In the **Hex data** box paste `0x79ba5097` (this means `acceptOwnership()`).
4. Confirm. It costs about a cent.

### Gas wallet refill (automatic)

The contract keeps the execution wallet topped up by itself. When a trade's profit is in WETH and the execution wallet holds **less than 0.002 ETH**, the contract sends it enough of that profit to bring it back to **0.004 ETH**. The rest goes to the owner as usual. A refill is only ever paid out of that trade's own profit, never out of anything else.

- Trades whose profit is in USDC or another token don't refill (most arbitrage on Base runs through WETH, so refills come often).
- To change the levels, the owner calls `setTopUp(below, to)` (amounts in wei), or set `TOPUP_BELOW_WEI` / `TOPUP_TO_WEI` when deploying. `setTopUp(0, 0)` turns it off.
- If the wallet is too low for the bot's full tip, it bids what it can afford instead of skipping the trade.
- You get a Telegram warning if it ever falls below 0.001 ETH (`LOW_GAS_BALANCE_ETH`).

Start the execution wallet with about **$6 of ETH per chain**: enough for the bot to bid at full strength. Less works too; the bot then bids lower until the first refill.

---

## 3. Put the bot on Railway

1. Go to railway.com, then *New Project*, then *Deploy from GitHub repo*, and pick **Arbitron**. Railway finds the `Dockerfile` and builds it.
2. Open the service, go to **Settings**, then **Source**, and select the branch you want to run.
3. Under **Settings**, set **Replicas = 1**. Two copies would fight over the same wallet.
4. Under **Settings**, add a **Volume** mounted at `/data`. This is where the circuit breaker remembers today's gas spend and losses across restarts.

### Variables (Variables tab, then *Raw Editor*)

Paste this and fill in the blanks. Every line here is safe. The private key comes in the next step, on its own.

```
ENABLED_CHAINS=base,arbitrum
DRY_RUN=true
LOG_LEVEL=info
BASE_HTTP_RPC_URLS=https://base-rpc.publicnode.com
BASE_WS_RPC_URL=wss://base-rpc.publicnode.com
BASE_EXECUTOR_ADDRESS=0xYourBaseExecutorAddress
BASE_EXECUTION_WALLET=0xYourExecutionWallet
ARBITRUM_HTTP_RPC_URLS=https://arbitrum-one-rpc.publicnode.com,https://arb1.arbitrum.io/rpc
ARBITRUM_WS_RPC_URL=wss://arbitrum-one-rpc.publicnode.com
ARBITRUM_EXECUTOR_ADDRESS=0xYourArbitrumExecutorAddress
ARBITRUM_EXECUTION_WALLET=0xYourExecutionWallet
CB_STATE_DIR=/data
KILL_SWITCH_FILE=/data/KILL
RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0
RAILWAY_DEPLOYMENT_DRAINING_SECONDS=15
```

- `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0` stops the old and new versions running at the same time during a redeploy. Both copies would use the same wallet and trip over each other's transactions.
- `DRAINING_SECONDS=15` gives a trade already in flight 15 s to finish before the old version is stopped.
- Both chains run at the same time in one service, each with its own watcher, nonces and circuit breaker. A problem on one chain doesn't stop the other. To run only one, list only that chain in `ENABLED_CHAINS`.
- `arb1.arbitrum.io` is in the Arbitrum list on purpose: publicnode refuses the log searches the liquidation worker needs on Arbitrum.
- If you have an Alchemy/QuickNode/dRPC key, put your URL **first**, separated by a comma, for example `BASE_WS_RPC_URL=wss://your-provider-url,wss://base-rpc.publicnode.com`.

All other settings use the defaults shown in `.env.example`, which are the values you approved.

**Watch-only first:** to only observe, leave out the two `*_EXECUTOR_ADDRESS` lines and the key below. The logs then show the opportunities it would have taken.

### The private key (sealed)

1. In MetaMask, open the **execution wallet** (not the owner), then *Account details*, then *Show private key*, and copy it.
2. In Railway's Variables tab, add a variable named `EXECUTOR_PRIVATE_KEY` and paste the key.
3. Click the variable's menu and choose **Seal**. After that, nobody can view it again, including you, Railway's UI and Railway's API. Railway only passes it to the running bot. If you ever need to change it, delete it and add a new one.

Never paste this key anywhere else: not in chat, not in GitHub, not in a file.

Inside the container, the launcher hands the key to a separate signer process running as its own user, then deletes the key from its own memory. The trading engine never has access to it. The signer checks every transaction itself before it signs: right contract, no ETH sent, minimum profit set, gas under the caps.

---

## 4. Check it's working

Open **Deployments**, then **View logs**. Within about a minute you should see:

- `chain started`: how many pools it is watching and how many trade routes it checks
- a `status` line every 30 s with `headAgeMs` (how far behind the chain it is; around 150 ms is good) and `fresh` pools
- `opportunity` lines when it sees a gap, each with the expected profit in dollars

With `DRY_RUN=true` it does the full check of each trade (including simulating it against the real chain) but **never sends anything**.

---

## 5. Going live (only when you're ready)

1. Let it run in dry-run for a while and read the `opportunity` lines. Are there gaps above your minimum profit? How often?
2. Change `DRY_RUN` to `false`. Railway restarts the bot with the new value.
3. Watch the first trades in the logs and on basescan.org, where you'll see the execution wallet's transactions and profit arriving at the owner wallet.

### Stopping it fast (kill switch)

- **Quickest:** set `LIVE=0` in Variables. Railway restarts the bot and it stops trading but keeps watching. Set `LIVE=1` to resume.
- **Fully off:** in Railway, open the service menu and choose *Remove deployment*, or set replicas to 0.
- **Automatic:** the bot stops itself if too many trades fail, or if the day's gas or losses pass the caps (`CB_DAILY_GAS_CAP_USD=50`, `CB_DAILY_DRAWDOWN_CAP_USD=100` by default).

### Withdrawing

The contract keeps **zero balance** between trades. Profit goes to the owner wallet inside the same transaction, so there is nothing to withdraw. Top up the execution wallet's gas when it runs low.

---

## Optional: alerts on your phone

1. In Telegram, message **@BotFather**, send `/newbot`, and follow the steps. It gives you a **token**.
2. Send any message to your new bot, then open `https://api.telegram.org/bot<token>/getUpdates` in a browser and find `"chat":{"id":...}`. That number is your **chat id**.
3. In Railway Variables add `TELEGRAM_BOT_TOKEN` (seal it like the private key) and `TELEGRAM_CHAT_ID`.

You'll get start, stop, crash, halt, stale-data and low-gas alerts, and a summary every day at midnight UTC. In dry-run the summary lists what it would have executed: how many separate opportunities, their simulated total, the best one, and the top routes. A gap nobody takes repeats on every block, so each opportunity is counted once, at its best.

**Control panel.** Send `/help` to your bot and a row of buttons appears:

| Button | What it does |
|---|---|
| `/status` | Running? Data fresh? Gas wallet, Aave borrowers watched, paused or halted |
| `/today` | Today so far, including the would-execute numbers |
| `/last` | The last 10 would-execute lines or trades, newest first |
| `/pause` | No new live trades on any chain. Dry-run checks and alerts keep going. Survives restarts (it creates the `/data/KILL` file) |
| `/resume` | Allows live trades again. Asks you to tap `/confirm_resume` within 60 seconds |

Only your chat id is answered; messages from anyone else are ignored. Messages sent while the bot was restarting are dropped, so an old `/resume` never fires later. To keep `/pause` but refuse `/resume` from chat, set `TELEGRAM_ALLOW_RESUME=false` (then resume by changing `LIVE` in Railway). `TELEGRAM_CONTROL=false` turns the panel off and leaves alerts only.

Optional dead-man's switch: make a free check at healthchecks.io and put its ping URL in `HEARTBEAT_URL`. If the bot stops pinging, healthchecks.io emails you.

## Your records

On the `/data` volume:

- `ledger/trades-YYYY-MM-DD.csv`: every trade try, with its profit and each cost.
- `ledger/fills-YYYY-MM-DD.csv`: rival trades on our pools, and why we didn't get them.

## Things to know

- **Every redeploy restarts the bot.** Changing a variable or pushing code restarts it. A restart takes about a minute, during which it isn't trading. Avoid doing this during your busy hours.
- **Public RPC limits.** publicnode occasionally throttles. The bot retries and falls back, but a free-tier private key makes it steadier.
- **Liquidations** are on alongside arbitrage. To turn them off, add `STRATEGY_LIQUIDATION=false`.
- **One key, two chains.** The single sealed `EXECUTOR_PRIVATE_KEY` signs for both chains. The signer only signs a Base transaction to your Base executor and an Arbitrum transaction to your Arbitrum executor, and checks the chain id on every one.
