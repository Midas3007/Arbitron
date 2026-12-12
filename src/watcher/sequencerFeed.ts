/**
 * Arbitrum sequencer feed: measurement first (TODO 15 Dec §6, steps 1 and 4).
 *
 * The sequencer publishes every transaction it accepts, in order, on a public WebSocket
 * (wss://arb1-feed.arbitrum.io/feed) before the block that contains it reaches RPCs. Fast bots
 * arbitrage straight behind big swaps they see there. Before we spend 2-3 days teaching the engine
 * to trade on it, this measures what it would buy us:
 *
 *   - lead time: for every swap on a pool we track, how many ms earlier its transaction appeared on
 *     the feed than its Swap log reached our watcher (median / p90);
 *   - coverage: how many of those swaps we saw on the feed at all;
 *   - early flags: how many of them a cheap calldata check (a tracked pool address, or two tracked
 *     tokens, in the calldata) would have flagged at feed time, which is what step 2 would act on.
 *
 * Read-only: no keys, no transactions, no effect on trading. If the feed drops, nothing changes;
 * it reconnects with back-off. Off unless SEQUENCER_FEED_URL is set.
 */
import { keccak256, parseTransaction, toHex, type Hex } from 'viem';
import WebSocket from 'ws';
import type { Logger } from '../utils/logger.js';
import type { Pool } from '../venues/pools.js';
import type { RawLog } from './feeds.js';

/** Nitro L1IncomingMessage header kinds / L2 message kinds (arbos/arbostypes, arbos/parse_l2.go). */
const L1_MESSAGE_KIND_L2 = 3;
const L2_KIND_BATCH = 3;
const L2_KIND_SIGNED_TX = 4;
const MAX_DEPTH = 16;

/** Signed transactions inside one L2 message (batches are nested, length-prefixed with uint64 BE). */
export function decodeL2Message(buf: Uint8Array, depth = 0): Uint8Array[] {
  if (!buf.length || depth > MAX_DEPTH) return [];
  const kind = buf[0];
  const body = buf.subarray(1);
  if (kind === L2_KIND_SIGNED_TX) return [body];
  if (kind !== L2_KIND_BATCH) return [];
  const out: Uint8Array[] = [];
  let i = 0;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  while (i + 8 <= body.length) {
    const len = Number(view.getBigUint64(i));
    i += 8;
    if (len > body.length - i) break; // malformed: stop rather than read past the end
    out.push(...decodeL2Message(body.subarray(i, i + len), depth + 1));
    i += len;
  }
  return out;
}

export interface FeedTx {
  seq: number;
  hash: Hex;
  raw: Uint8Array;
}

/** Parses one feed WebSocket frame (Nitro BroadcastMessage JSON) into transactions. */
export function parseFeedFrame(text: string): FeedTx[] {
  let msg: { messages?: { sequenceNumber?: number; message?: { message?: { header?: { kind?: number }; l2Msg?: string } } }[] };
  try {
    msg = JSON.parse(text);
  } catch {
    return [];
  }
  const out: FeedTx[] = [];
  for (const m of msg.messages ?? []) {
    const inner = m.message?.message;
    if (inner?.header?.kind !== L1_MESSAGE_KIND_L2 || typeof inner.l2Msg !== 'string') continue;
    const bytes = new Uint8Array(Buffer.from(inner.l2Msg, 'base64'));
    for (const raw of decodeL2Message(bytes)) out.push({ seq: m.sequenceNumber ?? -1, hash: keccak256(raw), raw });
  }
  return out;
}

/**
 * Cheap feed-time check: does this transaction's `to` or calldata name a tracked pool, or name two
 * tracked tokens (router paths name tokens, not pools)? Looks at 32-byte ABI words and at packed
 * 20-byte runs (V3 paths), so it costs one pass over the calldata.
 */
export function flagTx(raw: Uint8Array, pools: ReadonlySet<string>, tokens: ReadonlySet<string>): boolean {
  let to: string | undefined;
  let data: string;
  try {
    const tx = parseTransaction(toHex(raw));
    to = tx.to?.toLowerCase().slice(2);
    data = (tx.data ?? '0x').slice(2).toLowerCase();
  } catch {
    return false;
  }
  if (to && pools.has(to)) return true;
  let tokenHits = 0;
  const seen = new Set<string>();
  // Every 40-hex window starting on a byte boundary: catches both padded words and packed paths.
  for (let i = 8; i + 40 <= data.length; i += 2) {
    const a = data.slice(i, i + 40);
    if (pools.has(a)) return true;
    if (tokens.has(a) && !seen.has(a)) {
      seen.add(a);
      if (++tokenHits >= 2) return true;
    }
  }
  return false;
}

export interface FeedMeterOptions {
  url: string;
  logger: Logger;
  /** Tracked pools and tokens, lower-case, no 0x (for the feed-time flag). */
  pools: () => ReadonlySet<string>;
  tokens: ReadonlySet<string>;
  clock?: () => number;
  /** How long a feed tx is remembered while waiting for its block (ms). */
  keepMs?: number;
  connect?: (url: string) => WebSocket;
  /** Called for each flagged transaction (feed trading, TODO §6 step 2). */
  onFlagged?: (t: FeedTx) => void;
}

const pct = (xs: number[], q: number) => {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))]!);
};

export class SequencerFeedMeter {
  readonly stats = { frames: 0, txs: 0, flagged: 0, reconnects: 0, swapsSeen: 0, swapsOnFeed: 0, swapsFlagged: 0, lastSeq: -1 };
  /** tx hash -> when it appeared on the feed, and whether the cheap check flagged it. */
  private readonly seen = new Map<string, { at: number; flagged: boolean }>();
  private leads: number[] = [];
  /** Transactions already counted (a V2 swap emits Swap and Sync; count the tx once). */
  private readonly counted = new Set<string>();
  private ws?: WebSocket;
  private stopped = false;
  private backoffMs = 1_000;
  private readonly clock: () => number;
  private readonly keepMs: number;

  constructor(private readonly o: FeedMeterOptions) {
    this.clock = o.clock ?? Date.now;
    this.keepMs = o.keepMs ?? 60_000;
  }

  start(): void {
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close();
  }

  private connect(): void {
    if (this.stopped) return;
    const ws = (this.o.connect ?? ((u) => new WebSocket(u)))(this.o.url);
    this.ws = ws;
    ws.on('open', () => {
      this.backoffMs = 1_000;
      this.o.logger.info('sequencer feed connected');
    });
    ws.on('message', (d: WebSocket.RawData) => this.onFrame(d.toString()));
    const down = () => {
      if (this.ws !== ws || this.stopped) return;
      this.ws = undefined;
      this.stats.reconnects++;
      setTimeout(() => this.connect(), this.backoffMs).unref?.();
      this.backoffMs = Math.min(this.backoffMs * 2, 60_000);
    };
    ws.on('close', down);
    ws.on('error', (e) => {
      this.o.logger.debug({ err: (e as Error).message }, 'sequencer feed error');
      down();
    });
  }

  /** One feed frame. Public for tests. */
  onFrame(text: string): void {
    const now = this.clock();
    this.stats.frames++;
    const pools = this.o.pools();
    for (const t of parseFeedFrame(text)) {
      this.stats.txs++;
      this.stats.lastSeq = Math.max(this.stats.lastSeq, t.seq);
      const flagged = flagTx(t.raw, pools, this.o.tokens);
      if (flagged) {
        this.stats.flagged++;
        this.o.onFlagged?.(t);
      }
      this.seen.set(t.hash.toLowerCase(), { at: now, flagged });
    }
    if (this.seen.size > 50_000 || this.stats.frames % 200 === 0) this.trim(now);
  }

  private trim(now: number): void {
    for (const [h, v] of this.seen) {
      if (now - v.at <= this.keepMs) break; // insertion order = time order
      this.seen.delete(h);
    }
  }

  /** A Swap / Sync log on a tracked pool reached the watcher (watcher tap). */
  onPoolLog(_pool: Pool, l: RawLog): void {
    if (l.removed) return;
    const h = l.transactionHash.toLowerCase();
    if (this.counted.has(h)) return;
    this.counted.add(h);
    if (this.counted.size > 20_000) this.counted.delete(this.counted.values().next().value!);
    this.stats.swapsSeen++;
    const s = this.seen.get(h);
    if (!s) return;
    this.stats.swapsOnFeed++;
    if (s.flagged) this.stats.swapsFlagged++;
    this.leads.push(this.clock() - s.at);
    if (this.leads.length > 5_000) this.leads = this.leads.slice(-5_000);
  }

  statusFields(): Record<string, unknown> {
    const s = this.stats;
    return {
      seqFeed: {
        connected: this.ws?.readyState === WebSocket.OPEN,
        txs: s.txs,
        poolLogs: s.swapsSeen,
        onFeed: s.swapsOnFeed,
        flaggedEarly: s.swapsFlagged,
        leadMsMedian: pct(this.leads, 0.5),
        leadMsP90: pct(this.leads, 0.9),
        reconnects: s.reconnects,
      },
    };
  }

  /** One line for the daily summary / Telegram. */
  summaryLine(): string {
    const s = this.stats;
    const med = pct(this.leads, 0.5);
    if (!s.swapsSeen) return 'Sequencer feed: no pool logs yet';
    return `Sequencer feed (measuring): saw ${s.swapsOnFeed}/${s.swapsSeen} of our pools' swaps there first, median ${med ?? '?'} ms earlier (p90 ${pct(this.leads, 0.9) ?? '?'} ms); the calldata check flagged ${s.swapsFlagged} of them`;
  }
}
