/**
 * Block/log feeds. Two kinds, same output:
 *
 *  - WsFeed: eth_subscribe newHeads + logs on one WebSocket, auto-reconnect with backoff, and a
 *    watchdog that drops a socket that has gone quiet (no head for staleMs).
 *  - PollFeed: HTTP fallback, eth_getBlockByNumber(latest) + eth_getLogs per new range.
 *
 * Several feeds can run at once; the watcher keeps the first copy of each head/log (field notes:
 * several feeds, first copy wins). RPC URLs carry API keys, so feeds are only ever logged by label.
 */
import WebSocket from 'ws';
import type { Address, Hex, PublicClient } from 'viem';
import type { Logger } from '../utils/logger.js';

export interface Head {
  number: bigint;
  hash: Hex;
  parentHash: Hex;
  timestamp: bigint;
  baseFeePerGas: bigint;
  /** Local receive time (ms). */
  receivedAt: number;
  feed: string;
}

export interface RawLog {
  address: Address;
  topics: Hex[];
  data: Hex;
  blockNumber: bigint;
  blockHash: Hex;
  logIndex: number;
  transactionHash: Hex;
  removed: boolean;
  feed: string;
}

export interface LogFilter {
  /** Omitted only for topic-wide WebSocket subscriptions (race meter); HTTP getLogs needs it. */
  address?: Address | Address[];
  topics?: (Hex | Hex[] | null)[];
}

export interface FeedHandlers {
  onHead(h: Head): void;
  onLog(l: RawLog): void;
  /** Called when a feed (re)connects; the watcher back-fills anything missed while it was down. */
  onConnected(feed: string): void;
  onDisconnected(feed: string, reason: string): void;
}

export interface Feed {
  readonly label: string;
  start(): void;
  stop(): void;
  setFilters(filters: LogFilter[]): void;
  /** Optional: wake an adaptive polling feed immediately on external price/trade events. */
  wake?(): void;
}

const hexToBig = (h: string | undefined): bigint => (h ? BigInt(h) : 0n);

function parseHead(r: Record<string, string>, feed: string, now: number): Head {
  return {
    number: hexToBig(r.number),
    hash: r.hash as Hex,
    parentHash: r.parentHash as Hex,
    timestamp: hexToBig(r.timestamp),
    baseFeePerGas: hexToBig(r.baseFeePerGas),
    receivedAt: now,
    feed,
  };
}

export function parseLog(r: Record<string, unknown>, feed: string): RawLog {
  return {
    address: r.address as Address,
    topics: r.topics as Hex[],
    data: r.data as Hex,
    blockNumber: hexToBig(r.blockNumber as string),
    blockHash: r.blockHash as Hex,
    logIndex: Number(hexToBig(r.logIndex as string)),
    transactionHash: r.transactionHash as Hex,
    removed: Boolean(r.removed),
    feed,
  };
}

/**
 * eth_getLogs over HTTP with the address list split into chunks. Some providers reject long address
 * lists on HTTP (seen: a public Base endpoint refuses more than 10-15); on a refusal the chunk is
 * halved and retried down to single addresses.
 */
const learnedChunk = new WeakMap<PublicClient, number>();

export async function getLogsChunked(client: PublicClient, f: LogFilter, from: bigint, to: bigint): Promise<Record<string, unknown>[]> {
  if (!f.address) throw new Error('getLogsChunked needs an address filter');
  const addrs = Array.isArray(f.address) ? f.address : [f.address];
  const chunk = learnedChunk.get(client) ?? 10;
  const out: Record<string, unknown>[] = [];
  const run = async (list: Address[]): Promise<void> => {
    try {
      const logs = (await client.request({
        method: 'eth_getLogs',
        params: [{ ...f, address: list.length === 1 ? list[0] : list, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }],
      } as never)) as Record<string, unknown>[];
      out.push(...logs);
    } catch (e) {
      if (list.length <= 1) throw e;
      const mid = Math.ceil(list.length / 2);
      learnedChunk.set(client, Math.min(learnedChunk.get(client) ?? 10, mid)); // remember the provider's limit
      await run(list.slice(0, mid));
      await run(list.slice(mid));
    }
  };
  for (let i = 0; i < addrs.length; i += chunk) await run(addrs.slice(i, i + chunk));
  out.sort((a, b) => Number(BigInt(a.blockNumber as string) - BigInt(b.blockNumber as string)) || Number(BigInt(a.logIndex as string) - BigInt(b.logIndex as string)));
  return out;
}

export interface WsFeedOptions {
  url: string;
  label: string;
  handlers: FeedHandlers;
  logger: Logger;
  /** Reconnect if no head/pong arrives for this long. */
  staleMs: number;
  /** Subscribe to eth_subscribe('newHeads') (default true). Set false for log-only auxiliary feeds. */
  subscribeHeads?: boolean;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** Minimum reconnect delay when a provider rejects eth_subscribe due to rate limits (default 15_000 ms). */
  rateLimitBackoffMs?: number;
  clock?: () => number;
  /** Injectable for tests. */
  connect?: (url: string) => WebSocket;
}

const WS_RATE_LIMIT = /rate limit|too many|429|limit exceeded|quota/i;

export class WsFeed implements Feed {
  private ws?: WebSocket;
  private filters: LogFilter[] = [];
  private stopped = true;
  private backoff: number;
  private lastMsgAt = 0;
  private watchdog?: NodeJS.Timeout;
  private reconnectTimer?: NodeJS.Timeout;
  private nextId = 1;
  /** subscription id -> 'heads' | 'logs' */
  private subs = new Map<string, 'heads' | 'logs'>();
  private pendingSub = new Map<number, 'heads' | 'logs'>();

  constructor(private readonly o: WsFeedOptions) {
    this.backoff = o.minBackoffMs ?? 250;
  }

  get label(): string {
    return this.o.label;
  }

  private now(): number {
    return (this.o.clock ?? Date.now)();
  }

  start(): void {
    this.stopped = false;
    this.open();
    const subscribeHeads = this.o.subscribeHeads !== false;
    this.watchdog = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (!subscribeHeads) {
        try {
          this.ws.ping();
        } catch {
          /* ignore ping errors; close handler will reconnect */
        }
      }
      if (this.now() - this.lastMsgAt > this.o.staleMs) {
        this.o.logger.warn({ feed: this.label, quietMs: this.now() - this.lastMsgAt }, 'ws feed went quiet; reconnecting');
        this.ws.terminate();
      }
    }, Math.max(250, Math.floor(this.o.staleMs / 4)));
    this.watchdog.unref?.();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.watchdog);
    clearTimeout(this.reconnectTimer);
    this.ws?.removeAllListeners();
    this.ws?.terminate();
    this.ws = undefined;
  }

  setFilters(filters: LogFilter[]): void {
    this.filters = filters;
    // Simplest correct approach: resubscribe from scratch on the next connection.
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.terminate();
  }

  private send(method: string, params: unknown[], kind?: 'heads' | 'logs'): void {
    const id = this.nextId++;
    if (kind) this.pendingSub.set(id, kind);
    this.ws?.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  }

  private open(): void {
    if (this.stopped) return;
    const ws = (this.o.connect ?? ((u: string) => new WebSocket(u, { handshakeTimeout: 5_000, perMessageDeflate: false })))(this.o.url);
    this.ws = ws;
    this.subs.clear();
    this.pendingSub.clear();
    const subscribeHeads = this.o.subscribeHeads !== false;
    let notifiedConnected = false;
    const notifyConnected = () => {
      if (notifiedConnected || this.ws !== ws) return;
      notifiedConnected = true;
      this.backoff = this.o.minBackoffMs ?? 250;
      this.o.handlers.onConnected(this.label);
    };
    ws.on('pong', () => {
      this.lastMsgAt = this.now();
    });
    ws.on('open', () => {
      const sock = (ws as unknown as { _socket?: { setNoDelay?: (b: boolean) => void } })._socket;
      sock?.setNoDelay?.(true);
      this.lastMsgAt = this.now();
      if (subscribeHeads) this.send('eth_subscribe', ['newHeads'], 'heads');
      for (const f of this.filters) this.send('eth_subscribe', ['logs', f], 'logs');
      // Only signal connected immediately when no subscriptions need confirmation; otherwise wait
      // until every eth_subscribe succeeds so rate-limited rejects don't trigger backfill storms.
      if (this.pendingSub.size === 0) notifyConnected();
    });
    ws.on('message', (buf: WebSocket.RawData) => {
      this.lastMsgAt = this.now();
      let msg: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: { subscription: string; result: Record<string, unknown> } };
      try {
        msg = JSON.parse(buf.toString());
      } catch {
        return;
      }
      if (msg.id !== undefined) {
        const kind = this.pendingSub.get(msg.id);
        this.pendingSub.delete(msg.id);
        if (msg.error) {
          if (WS_RATE_LIMIT.test(msg.error.message ?? '')) {
            this.backoff = Math.max(this.backoff, this.o.rateLimitBackoffMs ?? 15_000);
          }
          this.o.logger.error({ feed: this.label, err: msg.error.message, retryInMs: this.backoff }, 'ws subscribe failed');
          ws.terminate();
        } else if (kind && typeof msg.result === 'string') {
          this.subs.set(msg.result, kind);
          if (this.pendingSub.size === 0) notifyConnected();
        }
        return;
      }
      if (msg.method !== 'eth_subscription' || !msg.params) return;
      const kind = this.subs.get(msg.params.subscription);
      if (kind === 'heads') this.o.handlers.onHead(parseHead(msg.params.result as Record<string, string>, this.label, this.now()));
      else if (kind === 'logs') this.o.handlers.onLog(parseLog(msg.params.result, this.label));
    });
    const onDown = (reason: string) => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      ws.removeAllListeners();
      ws.on('error', () => undefined);
      if (notifiedConnected) this.o.handlers.onDisconnected(this.label, reason);
      if (this.stopped) return;
      const wait = this.backoff;
      this.backoff = Math.min(this.backoff * 2, this.o.maxBackoffMs ?? 60_000);
      this.reconnectTimer = setTimeout(() => this.open(), wait);
      this.reconnectTimer.unref?.();
    };
    ws.on('close', (code: number) => onDown(`closed (${code})`));
    ws.on('error', (e: Error) => onDown(`error: ${e.message.replace(/\b[a-z]+:\/\/\S+/gi, '[url]')}`));
  }
}

export interface PollFeedOptions {
  client: PublicClient;
  label: string;
  handlers: FeedHandlers;
  logger: Logger;
  intervalMs: number;
  /** Back-off polling interval when no pool swaps/logs occur (default 4_000 ms). */
  quietIntervalMs?: number;
  /** Quiet window without pool activity before backing off to quietIntervalMs (default 4_000 ms). */
  quietAfterMs?: number;
  /** Max blocks per eth_getLogs call. */
  maxRange?: bigint;
  /** Injectable clock for tests. */
  clock?: () => number;
}

export class PollFeed implements Feed {
  private timer?: NodeJS.Timeout;
  private last?: bigint;
  private filters: LogFilter[] = [];
  private busy = false;
  private connected = false;
  private stopped = true;
  private lastActivityAt = 0;

  constructor(private readonly o: PollFeedOptions) {}

  get label(): string {
    return this.o.label;
  }

  private now(): number {
    return (this.o.clock ?? Date.now)();
  }

  setFilters(filters: LogFilter[]): void {
    this.filters = filters;
  }

  /** Current effective interval: fast when active, backed off to quietIntervalMs when market is quiet. */
  currentIntervalMs(): number {
    const active = this.o.intervalMs;
    const quiet = this.o.quietIntervalMs ?? Math.max(active, 4_000);
    if (quiet <= active) return active;
    const quietAfter = this.o.quietAfterMs ?? quiet;
    return this.now() - this.lastActivityAt >= quietAfter ? quiet : active;
  }

  /** Wakes the poll feed immediately (e.g. on a pool trade, sequencer tx, or oracle price move). */
  wake(): void {
    this.lastActivityAt = this.now();
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.busy) void this.tick();
  }

  start(): void {
    this.stopped = false;
    this.lastActivityAt = this.now();
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private scheduleNext(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), this.currentIntervalMs());
    this.timer.unref?.();
  }

  private async tick(): Promise<void> {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      const b = (await this.o.client.request({ method: 'eth_getBlockByNumber', params: ['latest', false] })) as unknown as Record<string, string>;
      const head = parseHead(b, this.label, this.now());
      if (!this.connected) {
        this.connected = true;
        this.o.handlers.onConnected(this.label);
      }
      if (this.last !== undefined && head.number <= this.last) return;
      const from = this.last === undefined ? head.number : this.last + 1n;
      const maxRange = this.o.maxRange ?? 500n;
      let sawLogs = false;
      if (head.number - from < maxRange) {
        for (const f of this.filters) {
          const logs = await getLogsChunked(this.o.client, f, from, head.number);
          if (logs.length > 0) sawLogs = true;
          for (const l of logs) this.o.handlers.onLog(parseLog(l, this.label));
        }
      }
      if (sawLogs) this.lastActivityAt = this.now();
      this.last = head.number;
      this.o.handlers.onHead(head);
    } catch (e) {
      if (this.connected) {
        this.connected = false;
        this.o.handlers.onDisconnected(this.label, (e as Error).message.split('\n')[0]!.replace(/\b[a-z]+:\/\/\S+/gi, '[url]'));
      }
    } finally {
      this.busy = false;
      this.scheduleNext();
    }
  }
}
