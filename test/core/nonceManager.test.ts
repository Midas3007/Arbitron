import { describe, expect, it } from 'vitest';
import { NonceManager } from '../../src/core/nonceManager.js';
import { sleep } from '../../src/utils/mutex.js';

const addr = '0x000000000000000000000000000000000000dEaD';

function source(start: number) {
  let reads = 0;
  return { reads: () => reads, getTransactionCount: async () => (reads++, start) };
}

describe('NonceManager', () => {
  it('serialises concurrent users and never hands out a nonce twice', async () => {
    const nm = new NonceManager(source(7), addr);
    const seen: number[] = [];
    let concurrent = 0;
    let maxConcurrent = 0;
    await Promise.all(
      Array.from({ length: 5 }, () =>
        nm.withNonce(async (n) => {
          concurrent++;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          await sleep(5);
          seen.push(n);
          concurrent--;
          return { consumed: true, value: n };
        }),
      ),
    );
    expect(seen).toEqual([7, 8, 9, 10, 11]);
    expect(maxConcurrent).toBe(1);
  });

  it('reuses a nonce that was not consumed', async () => {
    const nm = new NonceManager(source(3), addr);
    await nm.withNonce(async () => ({ consumed: false, value: null }));
    expect(await nm.withNonce(async (n) => ({ consumed: true, value: n }))).toBe(3);
  });

  it('re-reads from the node after an error', async () => {
    const src = source(3);
    const nm = new NonceManager(src, addr);
    await expect(nm.withNonce(async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await nm.withNonce(async (n) => ({ consumed: true, value: n }));
    expect(src.reads()).toBe(2);
  });

  it('tryWithNonce does not queue behind an in-flight tx', async () => {
    const nm = new NonceManager(source(0), addr);
    const slow = nm.withNonce(async (n) => (await sleep(20), { consumed: true, value: n }));
    await sleep(1);
    expect(nm.busy).toBe(true);
    expect(await nm.tryWithNonce(async (n) => ({ consumed: true, value: n }))).toBeNull();
    await slow;
  });
});
