/**
 * Measures what the isolated signer adds to each send (field notes §4: "if it adds more than
 * ~1 ms per send, sign in-process with the same checks").
 *
 *   npm run bench:signer
 *
 * Compares: (a) validate + sign in-process, (b) the same through the daemon over a Unix socket.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getAddress } from 'viem';
import { buildAllowlist } from '../src/config/allowlist.js';
import { FLASH_SOURCE, STRATEGY, VENUE, encodeExecute, hopData } from '../src/core/planCodec.js';
import { EnvKeySigner } from '../src/signer/backends.js';
import { SignerClient } from '../src/signer/client.js';
import { parseSignerEnv } from '../src/signer/env.js';
import { SignerDaemon } from '../src/signer/signerDaemon.js';
import { buildChainPolicy, validateTx } from '../src/signer/validator.js';
import { nullLogger } from '../src/utils/logger.js';

const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const; // anvil #1 (public)
const EXECUTOR = getAddress('0x1111111111111111111111111111111111111111');
const N = Number(process.env.N ?? 2000);
const a = buildAllowlist('base');

function tx(nonce: number) {
  const now = Math.floor(Date.now() / 1000);
  const data = encodeExecute(STRATEGY.CROSS_DEX, {
    flashSource: FLASH_SOURCE.UNIV4,
    flashNative: false,
    flashToken: a.tokenMap.USDC!,
    flashAmount: 20_000_000_000n,
    minProfit: 1_000_000n,
    deadline: BigInt(now + 10),
    hops: [
      { venue: VENUE.UNIV3, venueKey: a.venues.find((v) => v.kind === VENUE.UNIV3)!.key, pool: '0xd0b53D9277642d899DF5C87A3966A349A798F224', tokenIn: a.tokenMap.USDC!, tokenOut: a.tokenMap.WETH!, minOut: 0n, data: hopData.v3Fee(500) },
      { venue: VENUE.SLIPSTREAM, venueKey: a.venues.find((v) => v.kind === VENUE.SLIPSTREAM)!.key, pool: '0xb2cc224c1c9feE385f8ad6a55b4d94E92359DC59', tokenIn: a.tokenMap.WETH!, tokenOut: a.tokenMap.USDC!, minOut: 0n, data: hopData.tickSpacing(100) },
    ],
    extra: '0x',
    checks: [{ pool: '0xd0b53D9277642d899DF5C87A3966A349A798F224', minSqrtPriceX96: 1n, maxSqrtPriceX96: 2n ** 159n }],
  });
  return { chainId: 8453, to: EXECUTOR, data, nonce, gas: 600_000n, maxFeePerGas: 20_000_000n, maxPriorityFeePerGas: 1_000_000n };
}
const meta = { kind: 'execute', flashToken: { symbol: 'USDC', decimals: 6 } } as const;

function stats(label: string, xs: number[]) {
  xs.sort((x, y) => x - y);
  const q = (p: number) => xs[Math.min(xs.length - 1, Math.floor(p * xs.length))]!.toFixed(3);
  console.log(`${label.padEnd(34)} median ${q(0.5)} ms   p90 ${q(0.9)} ms   p99 ${q(0.99)} ms`);
}

async function main() {
  const backend = new EnvKeySigner(KEY);
  const from = await backend.address();
  const policy = buildChainPolicy('base', EXECUTOR);
  const limits = { maxGas: 3_000_000n, maxPriorityFeePerGas: 5_000_000_000n, maxFeePerGas: 50_000_000_000n, maxDeadlineSec: 120, allowCancel: true };

  const inproc: number[] = [];
  for (let i = 0; i < N; i++) {
    const t = tx(i);
    const s = performance.now();
    validateTx(policy, { type: 'eip1559', value: 0n, ...t }, meta, from, limits);
    await backend.signTransaction({ type: 'eip1559', value: 0n, ...t });
    inproc.push(performance.now() - s);
  }

  const socketPath = join(mkdtempSync(join(tmpdir(), 'bench-')), 's.sock');
  const env = parseSignerEnv({ SIGNER_BACKEND: 'env', EXECUTOR_PRIVATE_KEY: KEY, SIGNER_SOCKET_PATH: socketPath, BASE_EXECUTOR_ADDRESS: EXECUTOR, SIGNER_RATE_LIMIT_PER_MIN: '1000000' });
  const daemon = new SignerDaemon({ env, backend, logger: nullLogger });
  await daemon.start();
  const client = new SignerClient(socketPath);
  await client.ping();
  const viaDaemon: number[] = [];
  for (let i = 0; i < N; i++) {
    const t = tx(i);
    const s = performance.now();
    await client.sign(t, meta);
    viaDaemon.push(performance.now() - s);
  }
  client.close();
  await daemon.stop();

  console.log(`signer latency, ${N} signs each (validation + secp256k1 signature)`);
  stats('in-process', inproc);
  stats('daemon over unix socket', viaDaemon);
  const med = (xs: number[]) => xs[xs.length >> 1]!;
  console.log(`added by the daemon (median): ${(med(viaDaemon) - med(inproc)).toFixed(3)} ms`);
}

main();
