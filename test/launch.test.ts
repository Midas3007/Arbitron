import { describe, expect, it } from 'vitest';
import { splitEnv } from '../src/launch.js';
import { assertNoSignerSecrets } from '../src/config/env.js';

describe('launcher environment split', () => {
  const env = {
    EXECUTOR_PRIVATE_KEY: `0x${'ab'.repeat(32)}`,
    SIGNER_MAX_FEE_GWEI: '20',
    BASE_EXECUTOR_ADDRESS: `0x${'11'.repeat(20)}`,
    BASE_HTTP_RPC_URLS: 'https://rpc.example',
    DRY_RUN: 'false',
    PATH: '/usr/bin',
  };
  const { signerSettings, engineEnv } = splitEnv(env, '/tmp/x/signer.sock');

  it('gives the key and signer limits only to the signer', () => {
    expect(signerSettings.EXECUTOR_PRIVATE_KEY).toBe(env.EXECUTOR_PRIVATE_KEY);
    expect(signerSettings.SIGNER_MAX_FEE_GWEI).toBe('20');
    expect(signerSettings.SIGNER_BACKEND).toBe('env');
    expect(signerSettings.BASE_EXECUTOR_ADDRESS).toBe(env.BASE_EXECUTOR_ADDRESS);
    expect(signerSettings.SIGNER_SOCKET_PATH).toBe('/tmp/x/signer.sock');
    expect(signerSettings.BASE_HTTP_RPC_URLS).toBeUndefined();
  });

  it('the engine environment passes the engine own no-secrets check', () => {
    expect(engineEnv.EXECUTOR_PRIVATE_KEY).toBeUndefined();
    expect(engineEnv.SIGNER_MAX_FEE_GWEI).toBeUndefined();
    expect(engineEnv.SIGNER_SOCKET_PATH).toBe('/tmp/x/signer.sock');
    expect(engineEnv.BASE_HTTP_RPC_URLS).toBe('https://rpc.example');
    expect(() => assertNoSignerSecrets(engineEnv)).not.toThrow();
  });

  it('AWS / KMS settings also go only to the signer', () => {
    const s = splitEnv({ SIGNER_KMS_KEY_ID: 'k', AWS_ACCESS_KEY_ID: 'a', AWS_SECRET_ACCESS_KEY: 'b' }, '/s');
    expect(s.signerSettings.SIGNER_BACKEND).toBe('kms');
    expect(() => assertNoSignerSecrets(s.engineEnv)).not.toThrow();
  });
});
