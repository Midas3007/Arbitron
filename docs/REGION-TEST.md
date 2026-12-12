# Server region test (1 minute per region)

Arbitrum orders transactions first-come-first-served, so the milliseconds between our server and
the Arbitrum sequencer decide who wins a race. This test measures them from each Railway region.
It is read-only: no keys, no transactions, and the live bot is not touched.

## Steps

1. In Railway, open the Arbitron project and choose **+ New → GitHub Repo → Midas3007/Arbitron**.
   This makes a second, throwaway service. Don't change the live one.
2. In the new service's **Settings**:
   - **Source → Branch:** `claude/todo-15dec-builds` (the probe isn't on the live branch yet).
   - **Deploy → Custom Start Command:** `node dist/tools/regionProbe.js`
   - **Deploy → Restart Policy:** Never.
   - **Region:** pick the first region to test.
   - Add no variables. (Optional: copy `ARBITRUM_HTTP_RPC_URLS` and `BASE_HTTP_RPC_URLS` from the
     live service to time your own RPCs too; only their host names are printed.)
3. Deploy. After about a minute, open **Deploy Logs** and copy the table that ends with a line
   starting `RESULT`.
4. Change **Region**, redeploy, copy the table again. Repeat for every region Railway offers
   (today: US West, US East, EU West, Southeast Asia).
5. Delete the throwaway service.

Send me the `RESULT` lines. We keep the region with the lowest **Arbitrum sequencer median**; Base
matters less (its ordering is by tip, not arrival). Moving the live service is then one Railway
setting (Settings → Region) and a restart: no code change.

Expect: the Arbitrum sequencer is believed to run in US East, so US East should win by tens of
milliseconds; the test is how we confirm it.
