import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recoverTransactionAddress } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { nullLogger } from '../../src/utils/logger.js';
import { EnvKeySigner } from '../../src/signer/backends.js';
import { SignerClient, SignerError } from '../../src/signer/client.js';
import { parseSignerEnv } from '../../src/signer/env.js';
import { SignerDaemon } from '../../src/signer/signerDaemon.js';
import { ANVIL_ADDR, ANVIL_KEY, EXECUTOR, META, NOW, executeTx } from './fixtures.js';

const socketPath = join(mkdtempSync(join(tmpdir(), 'signer-')), 'signer.sock');
const env = parseSignerEnv({
  SIGNER_BACKEND: 'env',
  EXECUTOR_PRIVATE_KEY: ANVIL_KEY,
  SIGNER_SOCKET_PATH: socketPath,
  BASE_EXECUTOR_ADDRESS: EXECUTOR,
  SIGNER_RATE_LIMIT_PER_MIN: '1000',
  SIGNER_MAX_SIGS_PER_NONCE: '3',
});
const daemon = new SignerDaemon({ env, backend: new EnvKeySigner(ANVIL_KEY), logger: nullLogger, now: () => NOW });
const client = new SignerClient(socketPath);

beforeAll(() => daemon.start());
afterAll(async () => {
  client.close();
  await daemon.stop();
});

const strip = ({ type: _t, value: _v, ...rest }: ReturnType<typeof executeTx>) => ({ ...rest, to: rest.to as `0x${string}`, data: rest.data as `0x${string}` });

describe('signer daemon over a unix socket', () => {
  it('creates the socket with mode 0660', () => {
    expect(statSync(socketPath).mode & 0o777).toBe(0o660);
  });

  it('answers ping and address', async () => {
    expect(await client.ping()).toBe(true);
    expect(await client.address()).toBe(ANVIL_ADDR);
  });

  it('signs a valid execute and the signature recovers to the wallet', async () => {
    const res = await client.sign(strip(executeTx()), META);
    expect(res.from).toBe(ANVIL_ADDR);
    expect(await recoverTransactionAddress({ serializedTransaction: res.rawTx as `0x02${string}` })).toBe(ANVIL_ADDR);
  });

  it('refuses an invalid tx with REJECTED and keeps serving', async () => {
    await expect(client.sign({ ...strip(executeTx()), to: '0x9999999999999999999999999999999999999999' }, META)).rejects.toMatchObject({
      code: 'REJECTED',
    });
    expect(await client.ping()).toBe(true);
  });

  it('caps signatures per nonce', async () => {
    const tx = strip(executeTx(undefined, { nonce: 77 }));
    await client.sign(tx, META);
    await client.sign(tx, META);
    await client.sign(tx, META);
    await expect(client.sign(tx, META)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('rejects malformed requests', async () => {
    const r = await daemon.handle('{"v":1,"id":5,"method":"signRaw","bytes":"0x00"}');
    expect(r.ok).toBe(false);
    expect(await daemon.handle('not json')).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
  });

  it('client reports DISCONNECTED when no daemon is listening', async () => {
    const c = new SignerClient(join(tmpdir(), 'nope.sock'));
    await expect(c.ping()).rejects.toBeInstanceOf(SignerError);
  });
});

describe('signer env', () => {
  it('requires at least one executor', () => {
    expect(() => parseSignerEnv({ SIGNER_BACKEND: 'env', EXECUTOR_PRIVATE_KEY: ANVIL_KEY })).toThrow(/nothing to sign/);
  });
  it('refuses disabled template chains', () => {
    expect(() => parseSignerEnv({ SIGNER_BACKEND: 'env', EXECUTOR_PRIVATE_KEY: ANVIL_KEY, POLYGON_EXECUTOR_ADDRESS: EXECUTOR })).toThrow(/disabled/);
  });
  it('kms backend needs a key id', () => {
    expect(() => parseSignerEnv({ SIGNER_BACKEND: 'kms', BASE_EXECUTOR_ADDRESS: EXECUTOR })).toThrow(/SIGNER_KMS_KEY_ID/);
  });
});
