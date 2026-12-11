/**
 * Isolated signer daemon.
 *
 *   SIGNER_ENV_FILE=/etc/arbitron/.env.signer tsx src/signer/signerDaemon.ts
 *
 * Runs as its own OS user, loads secrets only from .env.signer, listens on a Unix socket
 * (mode 0660, group shared with the engine user) and signs nothing that fails
 * validator.ts. Every decision is written to the audit log.
 */
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { keccak256, type Address } from 'viem';
import { createLogger, type Logger, scrubUrls } from '../utils/logger.js';
import { EnvKeySigner, KmsSigner, type SignerBackend } from './backends.js';
import { loadSignerEnv, parseSignerEnv, type SignerEnv } from './env.js';
import {
  LineDecoder,
  PROTOCOL_VERSION,
  encodeMessage,
  requestSchema,
  type SignerErrorCode,
  type SignerResponse,
} from './protocol.js';
import { SignBudget, SignerRejection, buildChainPolicy, validateTx, type ChainPolicy } from './validator.js';

export interface DaemonOptions {
  env: SignerEnv;
  backend: SignerBackend;
  logger: Logger;
  /** Injectable clock (seconds) for tests. */
  now?: () => number;
}

export class SignerDaemon {
  private server?: Server;
  private readonly policies = new Map<number, ChainPolicy>();
  private readonly budget: SignBudget;
  private signerAddress?: Address;
  private readonly sockets = new Set<Socket>();

  constructor(private readonly opts: DaemonOptions) {
    for (const [chainId, { chain, executor }] of opts.env.executors) {
      this.policies.set(chainId, buildChainPolicy(chain, executor));
    }
    this.budget = new SignBudget(opts.env.limits.ratePerMin, opts.env.limits.maxSigsPerNonce);
  }

  async start(): Promise<void> {
    const { env, logger, backend } = this.opts;
    this.signerAddress = await backend.address();
    await removeStaleSocket(env.socketPath);

    this.server = createServer((sock) => this.onConnection(sock));
    // Create the socket owner-only (umask 077), then open it to exactly socketMode: no window in
    // which it exists with the default, wider permissions.
    const oldMask = process.umask(0o077);
    try {
      await new Promise<void>((resolve, reject) => {
        this.server!.once('error', reject);
        this.server!.listen(env.socketPath, () => resolve());
      });
    } finally {
      process.umask(oldMask);
    }
    chmodSync(env.socketPath, env.socketMode);
    logger.info(
      {
        backend: backend.name,
        address: this.signerAddress,
        socket: env.socketPath,
        chains: [...this.policies.values()].map((p) => ({ chain: p.chain, executor: p.executor })),
      },
      'signer daemon listening',
    );
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    if (existsSync(this.opts.env.socketPath)) unlinkSync(this.opts.env.socketPath);
  }

  private onConnection(sock: Socket): void {
    this.sockets.add(sock);
    sock.setEncoding('utf8');
    const decoder = new LineDecoder();
    // Requests on one connection are processed strictly in order.
    let chain = Promise.resolve();
    sock.on('data', (chunk: string) => {
      let lines: string[];
      try {
        lines = decoder.push(chunk);
      } catch {
        sock.write(encodeMessage(errorResponse(-1, 'TOO_LARGE', 'message exceeds max size')));
        sock.destroy();
        return;
      }
      for (const line of lines) {
        chain = chain.then(async () => {
          const res = await this.handle(line);
          if (!sock.destroyed) sock.write(encodeMessage(res));
        });
      }
    });
    sock.on('error', () => sock.destroy());
    sock.on('close', () => this.sockets.delete(sock));
  }

  /** Exposed for tests: processes one raw request line. */
  async handle(line: string): Promise<SignerResponse> {
    const { logger, backend, env } = this.opts;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return errorResponse(-1, 'BAD_REQUEST', 'invalid JSON');
    }
    const parsed = requestSchema.safeParse(raw);
    const id = typeof (raw as { id?: unknown })?.id === 'number' ? (raw as { id: number }).id : -1;
    if (!parsed.success) return errorResponse(id, 'BAD_REQUEST', parsed.error.issues[0]?.message ?? 'invalid request');
    const req = parsed.data;

    if (req.method === 'ping') return { v: PROTOCOL_VERSION, id, ok: true, result: { pong: true } };
    if (req.method === 'address') return { v: PROTOCOL_VERSION, id, ok: true, result: { address: this.signerAddress! } };

    const { tx, meta } = req;
    const audit = { opportunityId: meta.opportunityId, chainId: tx.chainId, nonce: tx.nonce, kind: meta.kind, to: tx.to };
    const policy = this.policies.get(tx.chainId);
    try {
      if (!policy) throw new SignerRejection(`chain ${tx.chainId} not configured`);
      const nowSec = this.opts.now?.() ?? Math.floor(Date.now() / 1000);
      const result = validateTx(policy, tx, meta, this.signerAddress!, env.limits, nowSec);
      this.budget.take(tx.chainId, tx.nonce);

      let rawTx: `0x${string}`;
      try {
        rawTx = await backend.signTransaction({
          type: 'eip1559',
          chainId: tx.chainId,
          to: tx.to as Address,
          data: tx.data as `0x${string}`,
          value: 0n,
          nonce: tx.nonce,
          gas: tx.gas,
          maxFeePerGas: tx.maxFeePerGas,
          maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
        });
      } catch (e) {
        logger.error({ ...audit, err: (e as Error).message }, 'backend signing failed');
        return errorResponse(id, 'BACKEND_ERROR', 'backend signing failed');
      }
      const hash = keccak256(rawTx);
      logger.info(
        {
          ...audit,
          decision: 'signed',
          hash,
          strategyId: result.strategyId,
          flashSource: result.plan?.flashSource,
          flashToken: result.plan?.flashToken,
          flashAmount: result.plan?.flashAmount,
          minProfit: result.plan?.minProfit,
          hops: result.plan?.hops.length,
          gas: tx.gas,
          maxFeePerGas: tx.maxFeePerGas,
          maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
        },
        'audit',
      );
      return { v: PROTOCOL_VERSION, id, ok: true, result: { rawTx, hash, from: this.signerAddress! } };
    } catch (e) {
      if (e instanceof SignerRejection) {
        const code: SignerErrorCode = /rate limit|signature cap/.test(e.message) ? 'RATE_LIMITED' : 'REJECTED';
        logger.warn({ ...audit, decision: 'rejected', reason: e.message }, 'audit');
        return errorResponse(id, code, e.message);
      }
      logger.error({ ...audit, err: (e as Error).message }, 'unexpected signer error');
      return errorResponse(id, 'BACKEND_ERROR', 'internal error');
    }
  }
}

function errorResponse(id: number, code: SignerErrorCode, message: string): SignerResponse {
  return { v: PROTOCOL_VERSION, id, ok: false, error: { code, message } };
}

/** Removes a leftover socket file, but refuses if another daemon is actually listening on it. */
async function removeStaleSocket(path: string): Promise<void> {
  if (!existsSync(path)) return;
  const alive = await new Promise<boolean>((resolve) => {
    const c = createConnection(path);
    c.once('connect', () => {
      c.destroy();
      resolve(true);
    });
    c.once('error', () => resolve(false));
  });
  if (alive) throw new Error(`another process is listening on ${path}`);
  unlinkSync(path);
}

export function createBackend(env: SignerEnv): SignerBackend {
  if (env.backend === 'kms') return KmsSigner.create(env.kmsKeyId!, env.kmsRegion, env.awsCredentials);
  return new EnvKeySigner(env.privateKey!);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<void> {
  const logger = createLogger('signer');
  // SIGNER_ENV_FROM=stdin: the launcher (src/launch.ts) pipes the settings in as JSON, so the key is
  // never in any process environment or on disk. Otherwise: the chmod-600 .env.signer file.
  const env = process.env.SIGNER_ENV_FROM === 'stdin' ? parseSignerEnv(JSON.parse(await readStdin()) as Record<string, string>) : loadSignerEnv();
  if (env.backend === 'env') logger.info('local-key backend: the key lives only in this process\'s memory');
  const daemon = new SignerDaemon({ env, backend: createBackend(env), logger });
  await daemon.start();
  const shutdown = async (sig: string) => {
    logger.info({ sig }, 'shutting down');
    await daemon.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    console.error(scrubUrls(e instanceof Error ? `${e.name}: ${e.message}` : String(e)));
    process.exit(1);
  });
}
