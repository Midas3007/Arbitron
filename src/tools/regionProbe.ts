/**
 * Server region test (TODO 15 Dec, recommendation 3; field notes §4.7).
 *
 * Arbitrum orders transactions first-come-first-served, so milliseconds to the sequencer decide
 * races. This measures, from wherever it runs, the round trip to each chain's sequencer endpoint,
 * its live feed, and the RPCs in the environment. Read-only: no keys, no transactions, ~1 minute.
 *
 * Run it in each Railway region (see docs/REGION-TEST.md) and keep the region with the lowest
 * Arbitrum sequencer median.
 *
 *   node dist/tools/regionProbe.js            (in the Docker image)
 *   npx tsx src/tools/regionProbe.ts          (from the repo)
 *
 * Optional env: PROBE_ROUNDS (default 15), ARBITRUM_HTTP_RPC_URLS, BASE_HTTP_RPC_URLS.
 * RPC URLs are printed as host only, so API keys in their paths never reach the logs.
 */
import { lookup } from 'node:dns/promises';
import { Agent, request } from 'node:https';
import { connect } from 'node:net';
import { performance } from 'node:perf_hooks';

export interface Target {
  chain: 'arbitrum' | 'base';
  label: string;
  url: string;
  kind: 'rpc' | 'feed';
}

/** Public endpoints run by each chain's operator (checked 12 Dec 2026; re-check if one fails). */
export const DEFAULT_TARGETS: Target[] = [
  { chain: 'arbitrum', label: 'Arbitrum sequencer RPC (Offchain Labs)', url: 'https://arb1.arbitrum.io/rpc', kind: 'rpc' },
  { chain: 'arbitrum', label: 'Arbitrum sequencer feed', url: 'wss://arb1-feed.arbitrum.io/feed', kind: 'feed' },
  { chain: 'base', label: 'Base sequencer (send endpoint)', url: 'https://mainnet-sequencer.base.org', kind: 'rpc' },
  { chain: 'base', label: 'Base public RPC', url: 'https://mainnet.base.org', kind: 'rpc' },
  { chain: 'base', label: 'Base Flashblocks feed', url: 'wss://mainnet.flashblocks.base.org/ws', kind: 'feed' },
];

export function stats(xs: number[]): { n: number; min: number; median: number; p90: number } | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))]!;
  return { n: s.length, min: s[0]!, median: at(0.5), p90: at(0.9) };
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid-url';
  }
}

async function tcpConnectMs(host: string, port: number, timeoutMs = 5_000): Promise<number> {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const s = connect({ host, port });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error('timeout'));
    }, timeoutMs);
    s.once('connect', () => {
      clearTimeout(timer);
      const ms = performance.now() - t0;
      s.destroy();
      resolve(ms);
    });
    s.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

function rpcCall(url: string, agent: Agent, timeoutMs = 5_000): Promise<number> {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] });
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', agent, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: timeoutMs }, (res) => {
      res.resume();
      res.on('end', () => (res.statusCode && res.statusCode < 500 ? resolve(performance.now() - t0) : reject(new Error(`HTTP ${res.statusCode}`))));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

export interface ProbeResult {
  target: Target;
  host: string;
  ip?: string;
  tcp?: ReturnType<typeof stats>;
  rpc?: ReturnType<typeof stats>;
  /** feeds: time to open the socket, and messages seen in the listening window */
  feedOpenMs?: number;
  feedMsgs?: number;
  error?: string;
}

async function probeRpc(t: Target, rounds: number): Promise<ProbeResult> {
  const u = new URL(t.url);
  const r: ProbeResult = { target: t, host: u.host };
  try {
    r.ip = (await lookup(u.hostname)).address;
    const tcp: number[] = [];
    for (let i = 0; i < Math.min(rounds, 5); i++) tcp.push(await tcpConnectMs(u.hostname, Number(u.port || 443)));
    r.tcp = stats(tcp);
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    await rpcCall(t.url, agent); // warm-up: TLS handshake, not counted
    const rtt: number[] = [];
    for (let i = 0; i < rounds; i++) rtt.push(await rpcCall(t.url, agent));
    agent.destroy();
    r.rpc = stats(rtt);
  } catch (e) {
    r.error = (e as Error).message.slice(0, 80);
  }
  return r;
}

async function probeFeed(t: Target, listenMs: number): Promise<ProbeResult> {
  const u = new URL(t.url);
  const r: ProbeResult = { target: t, host: u.host };
  try {
    r.ip = (await lookup(u.hostname)).address;
    r.tcp = stats([await tcpConnectMs(u.hostname, Number(u.port || 443))]);
    const WS = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
    if (!WS) throw new Error('no WebSocket in this Node (needs Node 22+)');
    await new Promise<void>((resolve, reject) => {
      const t0 = performance.now();
      const ws = new WS(t.url);
      let msgs = 0;
      const done = setTimeout(() => {
        r.feedMsgs = msgs;
        ws.close();
        resolve();
      }, listenMs + 5_000);
      ws.onopen = () => {
        r.feedOpenMs = performance.now() - t0;
        clearTimeout(done);
        setTimeout(() => {
          r.feedMsgs = msgs;
          ws.close();
          resolve();
        }, listenMs);
      };
      ws.onmessage = () => msgs++;
      ws.onerror = () => {
        clearTimeout(done);
        reject(new Error('websocket error'));
      };
    });
  } catch (e) {
    r.error = (e as Error).message.slice(0, 80);
  }
  return r;
}

export function envTargets(env: NodeJS.ProcessEnv): Target[] {
  const out: Target[] = [];
  for (const [chain, key] of [
    ['arbitrum', 'ARBITRUM_HTTP_RPC_URLS'],
    ['base', 'BASE_HTTP_RPC_URLS'],
  ] as const) {
    for (const url of (env[key] ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
      if (DEFAULT_TARGETS.some((d) => d.url === url)) continue;
      out.push({ chain, label: `your RPC ${hostOf(url)}`, url, kind: 'rpc' });
    }
  }
  return out;
}

const f = (x: number | undefined) => (x === undefined ? '   -' : x.toFixed(1).padStart(6));

export function formatReport(region: string, results: ProbeResult[]): string {
  const lines = [`Region probe from ${region} at ${new Date().toISOString()}`, ''];
  lines.push('target                                   host                              tcp ms   rpc median  rpc p90   feed open  feed msgs');
  for (const r of results) {
    const row = [
      r.target.label.padEnd(40).slice(0, 40),
      r.host.padEnd(33).slice(0, 33),
      f(r.tcp?.median),
      f(r.rpc?.median).padStart(11),
      f(r.rpc?.p90).padStart(8),
      f(r.feedOpenMs).padStart(10),
      String(r.feedMsgs ?? '-').padStart(10),
    ].join(' ');
    lines.push(r.error ? `${row}   ERROR ${r.error}` : row);
  }
  const seq = results.find((r) => r.target.url === DEFAULT_TARGETS[0]!.url);
  lines.push('');
  lines.push(
    seq?.rpc
      ? `RESULT ${region}: Arbitrum sequencer median ${seq.rpc.median.toFixed(1)} ms (tcp ${seq.tcp?.median.toFixed(1) ?? '?'} ms). Lower is better; compare regions on this number.`
      : `RESULT ${region}: Arbitrum sequencer unreachable (${seq?.error ?? 'not probed'})`,
  );
  return lines.join('\n');
}

export async function runProbe(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const rounds = Math.max(3, Math.min(100, Number(env.PROBE_ROUNDS ?? 15) || 15));
  const region = env.RAILWAY_REPLICA_REGION ?? env.RAILWAY_REGION ?? env.PROBE_REGION ?? 'unknown region';
  const results: ProbeResult[] = [];
  for (const t of [...DEFAULT_TARGETS, ...envTargets(env)]) {
    results.push(t.kind === 'rpc' ? await probeRpc(t, rounds) : await probeFeed(t, 10_000));
  }
  return formatReport(region, results);
}

const isMain = process.argv[1] && /regionProbe\.(ts|js)$/.test(process.argv[1]);
if (isMain) {
  runProbe()
    .then((report) => {
      console.log(report);
      process.exit(0);
    })
    .catch((e) => {
      console.error(`probe failed: ${(e as Error).message}`);
      process.exit(1);
    });
}
