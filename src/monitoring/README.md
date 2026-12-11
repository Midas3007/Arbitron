# monitoring/

What happened, what it cost, and who beat us. Nothing in here can move money. The only inbound path is the Telegram control panel, which can read and pause / resume.

| File | What it does |
|---|---|
| `tradeMonitor.ts` | Wraps the broadcaster. For every try: split the cost into base gas, tip and L1 fee from the receipt; on a revert, replay the call at the landing block to name the error; keep today's totals and timing medians; roll over at UTC midnight. |
| `ledger.ts` | One CSV row per try in `trades-YYYY-MM-DD.csv` (route, flash source, gross, each cost, net, cost as % of gross, timing, head lag). |
| `reasons.ts` | Plain buckets for why a try ended (`gap-gone`, `below-min`, `gas-cap` ...) and why a tx reverted (`beaten-at-check`: under 100k gas, the cheap price check fired; `reverted-after-swap`: the expensive kind). |
| `raceMeter.ts` | Watches every swap on the chain (one WebSocket subscription), recognises arbitrage transactions (the sender ends up with more of one token and less of none), and for those touching our pools records the rival's gross, cost, tip and contract in `fills-YYYY-MM-DD.csv`, plus why we didn't take it (`outside-universe`, `same-block-backrun`, `lost-race`, `saw-not-sent`, `data-stale`, `below-our-min`, `no-gap-seen`). |
| `alerts.ts` | Telegram and/or webhook. Same alert at most once per `ALERT_COOLDOWN_MS`. URLs and 64-hex strings are stripped from every message. Optional heartbeat ping (`HEARTBEAT_URL`) so an outside service notices if the bot dies. |
| `telegramControl.ts` | The control panel: `/status`, `/today`, `/last` (read-only), `/pause` (creates the kill file), `/resume` (removes it after `/confirm_resume` within 60 s; off with `TELEGRAM_ALLOW_RESUME=false`). Your chat id only; backlog dropped at start. No command takes an amount, address or setting. |
| `summary.ts` | The daily message: tries, sends, wins, reverts by kind, gross / cost / net, best win, top routes, race meter board. |
| `rolling.ts` | Fixed-size window with median, for timings and head lag. |

The 30 s status line carries all of this (`today`, `timingMedianMs`, `race`, `liquidations`, `headLagMs`).
