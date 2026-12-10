/**
 * Kill switch (field notes §7). Live trading stops when either:
 *   - LIVE=0 in the environment (takes effect on the next start), or
 *   - the kill file exists (takes effect on the next opportunity, no restart):
 *       touch ./var/KILL        # stop
 *       rm ./var/KILL           # resume
 * The broadcaster checks this before every live submission. Dry-run assessment keeps running.
 */
import { existsSync } from 'node:fs';

export function makeKillSwitch(env: NodeJS.ProcessEnv = process.env, file = env.KILL_SWITCH_FILE ?? './var/KILL'): () => string | null {
  const envOff = env.LIVE === '0' || env.LIVE === 'false';
  return () => {
    if (envOff) return 'LIVE=0';
    if (existsSync(file)) return `kill file ${file} present`;
    return null;
  };
}
