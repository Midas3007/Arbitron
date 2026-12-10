/**
 * Signer daemon configuration. Loaded ONLY by the signer process, from .env.signer
 * (path overridable with SIGNER_ENV_FILE). Refuses a group/world-readable secrets file.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { parse as parseDotenv } from 'dotenv';
import { getAddress, type Address } from 'viem';
import { z } from 'zod';
import { CHAINS } from '../config/chains.js';
import type { ChainKey } from '../config/types.js';

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const gwei = z.coerce.number().positive();

const schema = z
  .object({
    SIGNER_BACKEND: z.enum(['kms', 'env']),
    SIGNER_KMS_KEY_ID: z.string().optional(),
    SIGNER_KMS_REGION: z.string().default('us-east-1'),
    AWS_ACCESS_KEY_ID: z.string().optional(),
    AWS_SECRET_ACCESS_KEY: z.string().optional(),
    AWS_SESSION_TOKEN: z.string().optional(),
    EXECUTOR_PRIVATE_KEY: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/, 'must be a 0x-prefixed 32-byte hex key')
      .optional()
      .or(z.literal('').transform(() => undefined)),
    SIGNER_SOCKET_PATH: z.string().default('/run/arbitron/signer.sock'),
    SIGNER_SOCKET_MODE: z.string().regex(/^0[0-7]{3}$/).default('0660'),
    SIGNER_MAX_GAS_LIMIT: z.coerce.bigint().positive().default(3_000_000n),
    SIGNER_MAX_PRIORITY_FEE_GWEI: gwei.default(5),
    SIGNER_MAX_FEE_GWEI: gwei.default(50),
    SIGNER_RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(120),
    /** Max seconds between now and Plan.deadline: stale plans are refused. */
    SIGNER_MAX_DEADLINE_SEC: z.coerce.number().int().positive().default(120),
    /** Max signatures per (chain, nonce): bounds gas-bump replacements. */
    SIGNER_MAX_SIGS_PER_NONCE: z.coerce.number().int().positive().default(8),
    SIGNER_ALLOW_CANCEL: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
  })
  .superRefine((v, ctx) => {
    if (v.SIGNER_BACKEND === 'kms' && !v.SIGNER_KMS_KEY_ID) {
      ctx.addIssue({ code: 'custom', message: 'SIGNER_KMS_KEY_ID is required for the kms backend' });
    }
    if (v.SIGNER_BACKEND === 'env' && !v.EXECUTOR_PRIVATE_KEY) {
      ctx.addIssue({ code: 'custom', message: 'EXECUTOR_PRIVATE_KEY is required for the env backend' });
    }
  });

export interface SignerEnv {
  backend: 'kms' | 'env';
  kmsKeyId?: string;
  kmsRegion: string;
  /** Static AWS credentials from the secrets file; absent -> SDK default chain (instance role). */
  awsCredentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
  privateKey?: `0x${string}`;
  socketPath: string;
  socketMode: number;
  /** chainId -> the ONLY executor address this daemon signs for on that chain. */
  executors: Map<number, { chain: ChainKey; executor: Address }>;
  limits: {
    maxGas: bigint;
    maxPriorityFeePerGas: bigint;
    maxFeePerGas: bigint;
    ratePerMin: number;
    maxDeadlineSec: number;
    maxSigsPerNonce: number;
    allowCancel: boolean;
  };
}

const gweiToWei = (g: number): bigint => BigInt(Math.round(g * 1e9));

export function parseSignerEnv(env: Record<string, string | undefined>): SignerEnv {
  const v = schema.parse(env);
  const executors = new Map<number, { chain: ChainKey; executor: Address }>();
  for (const cfg of Object.values(CHAINS)) {
    const raw = env[`${cfg.key.toUpperCase()}_EXECUTOR_ADDRESS`];
    if (!raw) continue;
    if (!cfg.enabled) throw new Error(`${cfg.key} is a disabled ${cfg.status} chain; refusing to sign for it`);
    executors.set(cfg.chainId, { chain: cfg.key, executor: getAddress(address.parse(raw)) });
  }
  if (executors.size === 0) throw new Error('no <CHAIN>_EXECUTOR_ADDRESS configured: nothing to sign for');
  return {
    backend: v.SIGNER_BACKEND,
    kmsKeyId: v.SIGNER_KMS_KEY_ID,
    kmsRegion: v.SIGNER_KMS_REGION,
    awsCredentials:
      v.AWS_ACCESS_KEY_ID && v.AWS_SECRET_ACCESS_KEY
        ? { accessKeyId: v.AWS_ACCESS_KEY_ID, secretAccessKey: v.AWS_SECRET_ACCESS_KEY, sessionToken: v.AWS_SESSION_TOKEN || undefined }
        : undefined,
    privateKey: v.EXECUTOR_PRIVATE_KEY as `0x${string}` | undefined,
    socketPath: v.SIGNER_SOCKET_PATH,
    socketMode: Number.parseInt(v.SIGNER_SOCKET_MODE, 8),
    executors,
    limits: {
      maxGas: v.SIGNER_MAX_GAS_LIMIT,
      maxPriorityFeePerGas: gweiToWei(v.SIGNER_MAX_PRIORITY_FEE_GWEI),
      maxFeePerGas: gweiToWei(v.SIGNER_MAX_FEE_GWEI),
      ratePerMin: v.SIGNER_RATE_LIMIT_PER_MIN,
      maxDeadlineSec: v.SIGNER_MAX_DEADLINE_SEC,
      maxSigsPerNonce: v.SIGNER_MAX_SIGS_PER_NONCE,
      allowCancel: v.SIGNER_ALLOW_CANCEL,
    },
  };
}

/**
 * Reads the secrets file (never process.env, so a key can't leak in from the parent shell
 * unnoticed) and parses it. Throws if the file is readable by group/other.
 */
export function loadSignerEnv(file = process.env.SIGNER_ENV_FILE ?? '.env.signer'): SignerEnv {
  if (!existsSync(file)) throw new Error(`signer env file not found: ${file}`);
  const mode = statSync(file).mode & 0o777;
  if (mode & 0o077 && process.env.SIGNER_ALLOW_INSECURE_ENV_FILE !== '1') {
    throw new Error(`${file} has mode 0${mode.toString(8)}; run: chmod 600 ${file}`);
  }
  return parseSignerEnv(parseDotenv(readFileSync(file)));
}
