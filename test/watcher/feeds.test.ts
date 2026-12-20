import { describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { nullLogger } from '../../src/utils/logger.js';
import { WsFeed, type Head, type RawLog } from '../../src/watcher/feeds.js';

function server(): Promise<{ wss: WebSocketServer; port: number; sockets: WebSocket[] }> {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0 });
    const sockets: WebSocket[] = [];
    wss.on('connection', (s) => {
      sockets.push(s);
      s.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        const id = m.params[0] === 'newHeads' ? '0xheads' : '0xlogs';
        s.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: id }));
        if (id === '0xheads') {
          s.send(JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xheads', result: { number: '0xa', hash: `0x${'1'.repeat(64)}`, parentHash: `0x${'0'.repeat(64)}`, timestamp: '0x1', baseFeePerGas: '0x5' } } }));
        } else {
          s.send(JSON.stringify({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xlogs', result: { address: `0x${'2'.repeat(40)}`, topics: [`0x${'3'.repeat(64)}`], data: '0x', blockNumber: '0xa', blockHash: `0x${'1'.repeat(64)}`, logIndex: '0x4', transactionHash: `0x${'5'.repeat(64)}`, removed: false } } }));
        }
      });
    });
    wss.on('listening', () => resolve({ wss, port: (wss.address() as { port: number }).port, sockets }));
  });
}

const until = async (f: () => boolean, ms = 3_000) => {
  for (let t = 0; t < ms && !f(); t += 20) await new Promise((r) => setTimeout(r, 20));
  expect(f()).toBe(true);
};

describe('WsFeed', () => {
  it('subscribes to heads and logs, parses them, and reconnects after the socket drops', async () => {
    const { wss, port, sockets } = await server();
    const heads: Head[] = [];
    const logs: RawLog[] = [];
    let connects = 0;
    const feed = new WsFeed({
      url: `ws://127.0.0.1:${port}`,
      label: 'test',
      logger: nullLogger,
      staleMs: 60_000,
      minBackoffMs: 20,
      handlers: { onHead: (h) => heads.push(h), onLog: (l) => logs.push(l), onConnected: () => connects++, onDisconnected: () => undefined },
    });
    feed.setFilters([{ address: `0x${'2'.repeat(40)}` }]);
    feed.start();
    await until(() => heads.length === 1 && logs.length === 1);
    expect(heads[0]).toMatchObject({ number: 10n, baseFeePerGas: 5n, feed: 'test' });
    expect(logs[0]).toMatchObject({ blockNumber: 10n, logIndex: 4, removed: false });
    sockets[0]!.terminate();
    await until(() => connects === 2 && heads.length === 2);
    feed.stop();
    wss.close();
  });

  it('drops a socket that goes quiet and reconnects', async () => {
    const { wss, port } = await server();
    let connects = 0;
    let downs = 0;
    const feed = new WsFeed({
      url: `ws://127.0.0.1:${port}`,
      label: 'quiet',
      logger: nullLogger,
      staleMs: 150,
      minBackoffMs: 20,
      handlers: { onHead: () => undefined, onLog: () => undefined, onConnected: () => connects++, onDisconnected: () => downs++ },
    });
    feed.start();
    await until(() => downs >= 1 && connects >= 2);
    feed.stop();
    wss.close();
  });

  it('backs off on rate-limited eth_subscribe instead of storming at minBackoffMs and respects subscribeHeads: false', async () => {
    const wss = new WebSocketServer({ port: 0 });
    const receivedMethods: string[] = [];
    let attempts = 0;
    await new Promise<void>((resolve) => wss.on('listening', () => resolve()));
    const port = (wss.address() as { port: number }).port;
    wss.on('connection', (s) => {
      attempts++;
      s.on('message', (raw) => {
        const m = JSON.parse(raw.toString()) as { id: number; params: string[] };
        receivedMethods.push(m.params[0]!);
        s.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32005, message: 'You reached Public endpoint rate limit' } }));
      });
    });

    let connects = 0;
    let disconnects = 0;
    const feed = new WsFeed({
      url: `ws://127.0.0.1:${port}`,
      label: 'rate-limited',
      logger: nullLogger,
      staleMs: 60_000,
      subscribeHeads: false,
      minBackoffMs: 20,
      rateLimitBackoffMs: 300,
      maxBackoffMs: 1_000,
      handlers: { onHead: () => undefined, onLog: () => undefined, onConnected: () => connects++, onDisconnected: () => disconnects++ },
    });
    feed.setFilters([{ address: `0x${'2'.repeat(40)}` }]);
    feed.start();
    // Wait 180 ms: if backoff had reset to 20ms on open, it would have reconnected ~8 times;
    // with rateLimitBackoffMs=300 it must stay at 1 attempt during that window, and never fire
    // onConnected/onDisconnected before eth_subscribe succeeds (prevents backfill storms).
    await new Promise((r) => setTimeout(r, 180));
    expect(attempts).toBe(1);
    expect(connects).toBe(0);
    expect(disconnects).toBe(0);
    expect(receivedMethods).toEqual(['logs']); // did NOT subscribe to newHeads
    feed.stop();
    wss.close();
  });
});
