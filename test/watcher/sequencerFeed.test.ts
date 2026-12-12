import { encodeFunctionData, keccak256, parseAbi, toBytes, type Address, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { nullLogger } from '../../src/utils/logger.js';
import { decodeL2Message, flagTx, parseFeedFrame, SequencerFeedMeter } from '../../src/watcher/sequencerFeed.js';
import type { RawLog } from '../../src/watcher/feeds.js';
import type { Pool } from '../../src/venues/pools.js';

const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const POOL = '0xC6962004f452bE9203591991D15f6b388e09E8D0' as Address;
const WETH = '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1' as Address;
const USDC = '0xaf88d065e77c8cC2239327C5EDb3A432268e5831' as Address;
const strip = (a: string) => a.toLowerCase().slice(2);

async function signedTx(to: Address, data: Hex, nonce = 0): Promise<Uint8Array> {
  const acct = privateKeyToAccount(KEY);
  const raw = await acct.signTransaction({ type: 'eip1559', chainId: 42161, nonce, to, data, gas: 300_000n, maxFeePerGas: 10n ** 8n, maxPriorityFeePerGas: 0n, value: 0n });
  return toBytes(raw);
}

const signedMsg = (tx: Uint8Array) => Uint8Array.from([4, ...tx]);
function batch(...parts: Uint8Array[]): Uint8Array {
  const out: number[] = [3];
  for (const p of parts) {
    const len = new Uint8Array(8);
    new DataView(len.buffer).setBigUint64(0, BigInt(p.length));
    out.push(...len, ...p);
  }
  return Uint8Array.from(out);
}
const frame = (seq: number, l2: Uint8Array, kind = 3) =>
  JSON.stringify({ version: 1, messages: [{ sequenceNumber: seq, message: { message: { header: { kind }, l2Msg: Buffer.from(l2).toString('base64') }, delayedMessagesRead: 1 } }] });

describe('Arbitrum sequencer feed', () => {
  it('decodes a single signed tx and nested batches; tx hash = keccak(raw)', async () => {
    const a = await signedTx(POOL, '0x');
    const b = await signedTx(USDC, '0x', 1);
    expect(decodeL2Message(signedMsg(a))).toEqual([a]);
    const nested = batch(signedMsg(a), batch(signedMsg(b)));
    const txs = parseFeedFrame(frame(7, nested));
    expect(txs.map((t) => t.hash)).toEqual([keccak256(a), keccak256(b)]);
    expect(txs[0]!.seq).toBe(7);
  });

  it('ignores non-L2 messages, junk, and truncated batches without throwing', async () => {
    const a = await signedTx(POOL, '0x');
    expect(parseFeedFrame(frame(1, signedMsg(a), 12))).toEqual([]);
    expect(parseFeedFrame('not json')).toEqual([]);
    const bad = batch(signedMsg(a)).slice(0, 20);
    expect(decodeL2Message(bad)).toEqual([]);
  });

  it('flags txs naming a tracked pool, or two tracked tokens (router paths)', async () => {
    const pools = new Set([strip(POOL)]);
    const tokens = new Set([strip(WETH), strip(USDC)]);
    expect(flagTx(await signedTx(POOL, '0x'), pools, tokens)).toBe(true);
    const router = '0x00000000000000000000000000000000000000aa' as Address;
    const path = `0x${strip(WETH)}0001f4${strip(USDC)}` as Hex; // packed V3 path
    const data = encodeFunctionData({ abi: parseAbi(['function exactInput(bytes path, uint256 amt)']), args: [path, 1n] });
    expect(flagTx(await signedTx(router, data), pools, tokens)).toBe(true);
    const one = encodeFunctionData({ abi: parseAbi(['function approve(address,uint256)']), args: [WETH, 1n] });
    expect(flagTx(await signedTx(router, one), pools, tokens)).toBe(false);
  });

  it('measures how much earlier our pools’ swaps appear on the feed (each tx counted once)', async () => {
    let now = 1_000;
    const m = new SequencerFeedMeter({ url: 'wss://x', logger: nullLogger, pools: () => new Set([strip(POOL)]), tokens: new Set(), clock: () => now });
    const a = await signedTx(POOL, '0x');
    m.onFrame(frame(1, signedMsg(a)));
    now += 640;
    const log = { transactionHash: keccak256(a), removed: false } as RawLog;
    m.onPoolLog({} as Pool, log);
    m.onPoolLog({} as Pool, log); // Sync after Swap, same tx
    m.onPoolLog({} as Pool, { transactionHash: `0x${'11'.repeat(32)}`, removed: false } as RawLog);
    const f = m.statusFields().seqFeed as Record<string, unknown>;
    expect(f).toMatchObject({ poolLogs: 2, onFeed: 1, flaggedEarly: 1, leadMsMedian: 640 });
    expect(m.summaryLine()).toContain('1/2');
  });
});
