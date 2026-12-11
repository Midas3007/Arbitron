import { mkdtempSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeErrorResult, encodeFunctionResult, toHex, type Address } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { UNIFIED_EXECUTOR_ABI } from '../../src/core/executorAbi.js';
import { RevmSidecarSimulator } from '../../src/sim/revmSidecar.js';
import type { SimResult, Simulator } from '../../src/sim/simulator.js';
import { nullLogger } from '../../src/utils/logger.js';

const REQ = { from: '0x0000000000000000000000000000000000000001' as Address, to: '0x0000000000000000000000000000000000000002' as Address, data: '0x1234' as const };
const FALLBACK: SimResult = { ok: true, profit: 7n, gasUsed: 99n };

type Reply = (req: { id: number; method: string; params: Record<string, string> }) => object | null;

const open: { server?: Server; sim?: RevmSidecarSimulator }[] = [];
afterEach(() => {
  for (const o of open.splice(0)) {
    o.sim?.close();
    o.server?.close();
  }
});

async function setup(reply: Reply | null, head?: bigint) {
  const path = join(mkdtempSync(join(tmpdir(), 'revm-')), 'revm.sock');
  let server: Server | undefined;
  if (reply) {
    server = createServer((s: Socket) => {
      let buf = '';
      s.setEncoding('utf8');
      s.on('data', (c: string) => {
        buf += c;
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const req = JSON.parse(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          const out = reply(req);
          if (out) s.write(typeof out === 'string' ? out : `${JSON.stringify({ id: req.id, ...out })}\n`);
        }
      });
    });
    await new Promise<void>((ok) => server!.listen(path, ok));
  }
  let fallbacks = 0;
  const fallback: Simulator = { simulate: async () => (fallbacks++, FALLBACK) };
  const sim = new RevmSidecarSimulator({ socketPath: path, fallback, logger: nullLogger, timeoutMs: 100, head: () => head });
  open.push({ server, sim });
  await new Promise((ok) => setTimeout(ok, 30)); // eager connect
  return { sim, fallbacks: () => fallbacks };
}

describe('RevmSidecarSimulator', () => {
  it('uses the sidecar answer: profit decoded from execute() output, gas as reported', async () => {
    let seen: Record<string, string> | undefined;
    const { sim, fallbacks } = await setup((r) => {
      seen = r.params;
      return { result: { success: true, output: encodeFunctionResult({ abi: UNIFIED_EXECUTOR_ABI, functionName: 'execute', result: 1234n }), gasUsed: toHex(400_000n), blockNumber: toHex(100n) } };
    }, 100n);
    expect(await sim.simulate(REQ)).toEqual({ ok: true, profit: 1234n, gasUsed: 400_000n, blockNumber: 100n });
    expect(seen).toEqual({ from: REQ.from, to: REQ.to, data: REQ.data, block: 'latest' });
    expect(fallbacks()).toBe(0);
    expect(sim.stats.sidecar).toBe(1);
  });

  it('decodes a revert into the contract error name', async () => {
    const { sim } = await setup(() => ({ result: { success: false, output: encodeErrorResult({ abi: UNIFIED_EXECUTOR_ABI, errorName: 'BrokenRoute' }) } }));
    expect(await sim.simulate(REQ)).toMatchObject({ ok: false, errorName: 'BrokenRoute' });
  });

  it('falls back to eth_call when the sidecar is slow, behind the chain, broken, or absent', async () => {
    const slow = await setup(() => null);
    expect(await slow.sim.simulate(REQ)).toEqual(FALLBACK);
    expect(slow.sim.stats.timeouts).toBe(1);

    const behind = await setup(() => ({ result: { success: true, output: encodeFunctionResult({ abi: UNIFIED_EXECUTOR_ABI, functionName: 'execute', result: 1n }), gasUsed: '0x1', blockNumber: toHex(99n) } }), 100n);
    expect(await behind.sim.simulate(REQ)).toEqual(FALLBACK);
    expect(behind.sim.stats.behind).toBe(1);

    const garbage = await setup(() => ({ result: { success: true, output: 'nope' } }));
    expect(await garbage.sim.simulate(REQ)).toEqual(FALLBACK);
    const noGas = await setup(() => ({ result: { success: true, output: encodeFunctionResult({ abi: UNIFIED_EXECUTOR_ABI, functionName: 'execute', result: 1n }) } }));
    expect(await noGas.sim.simulate(REQ)).toEqual(FALLBACK);
    const err = await setup(() => ({ error: { message: 'boom' } }));
    expect(await err.sim.simulate(REQ)).toEqual(FALLBACK);

    const absent = await setup(null);
    expect(await absent.sim.simulate(REQ)).toEqual(FALLBACK);
    expect(absent.fallbacks()).toBe(1);
  });

  it('drops a sidecar that sends an oversized line and falls back', async () => {
    const big = await setup((r) => `${JSON.stringify({ id: r.id, result: { success: true, output: `0x${'00'.repeat(200_000)}` } })}\n` as unknown as object);
    expect(await big.sim.simulate(REQ)).toEqual(FALLBACK);
    expect(big.sim.stats.errors).toBeGreaterThan(0);
  });
});
