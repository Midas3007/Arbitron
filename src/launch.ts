/**
 * Single-container launcher (Railway, or any host where secrets arrive as environment variables).
 *
 * Railway puts every service variable, the private key included, into the container's environment.
 * The design rule is still: the engine never sees the key. So this launcher:
 *
 *   1. copies the signer's settings (key included) out of its own environment, and deletes them;
 *   2. starts the signer daemon as the unprivileged user `signer` and hands it the settings as JSON
 *      on stdin. The key is never in the signer's environment, argv or on disk;
 *   3. waits for the signer's Unix socket, then starts the engine as the unprivileged user `engine`
 *      with a scrubbed environment (no key, no signer settings). The engine also refuses to boot
 *      if a key ever shows up in its environment;
 *   4. if either process exits, stops the other and exits non-zero so the platform restarts both.
 *
 * Why two users: /proc/<pid>/environ and process memory of another user's process are not readable,
 * so code running in the engine (the part that talks to the internet) can't read the key from this
 * launcher (root) or from the signer.
 *
 * Without a key and with DRY_RUN not false, only the engine is started (dry-run / watch-only).
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, chownSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIGNER_SECRET_VARS } from './config/env.js';

const here = dirname(fileURLToPath(import.meta.url));
const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
const nodeArgs = ext === '.ts' ? ['--import', 'tsx'] : [];

const log = (msg: string, extra: Record<string, unknown> = {}) =>
  process.stdout.write(`${JSON.stringify({ level: 30, time: new Date().toISOString(), proc: 'launcher', msg, ...extra })}\n`);

/** Variables only the signer receives. */
const isSignerVar = (k: string): boolean =>
  (SIGNER_SECRET_VARS as readonly string[]).includes(k) ||
  (k.startsWith('SIGNER_') && k !== 'SIGNER_SOCKET_PATH') ||
  k === 'SIGNER_BACKEND';

/** Signer gets its settings + the key; the engine gets everything else and never the key. */
export function splitEnv(env: NodeJS.ProcessEnv, socketPath: string): { signerSettings: Record<string, string>; engineEnv: NodeJS.ProcessEnv } {
  const signerSettings: Record<string, string> = { SIGNER_SOCKET_PATH: socketPath };
  const engineEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (isSignerVar(k)) signerSettings[k] = v;
    else engineEnv[k] = v;
    if (/_EXECUTOR_ADDRESS$/.test(k)) signerSettings[k] = v; // the signer's per-chain allowlist
  }
  if ((signerSettings.EXECUTOR_PRIVATE_KEY || signerSettings.SIGNER_KMS_KEY_ID) && !signerSettings.SIGNER_BACKEND) {
    signerSettings.SIGNER_BACKEND = signerSettings.SIGNER_KMS_KEY_ID ? 'kms' : 'env';
  }
  engineEnv.SIGNER_SOCKET_PATH = socketPath;
  return { signerSettings, engineEnv };
}

interface Ids {
  uid?: number;
  gid?: number;
}

function userIds(name: string): Ids {
  if (process.getuid?.() !== 0) return {}; // not root: run everything as the current user (local dev)
  const u = spawnSync('id', ['-u', name], { encoding: 'utf8' });
  const g = spawnSync('id', ['-g', name], { encoding: 'utf8' });
  if (u.status !== 0 || g.status !== 0) throw new Error(`system user "${name}" missing (see Dockerfile)`);
  return { uid: Number(u.stdout.trim()), gid: Number(g.stdout.trim()) };
}

async function waitForFile(path: string, ms: number): Promise<boolean> {
  for (let t = 0; t < ms; t += 100) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function main(): Promise<void> {
  const env = process.env;
  const socketPath = env.SIGNER_SOCKET_PATH || '/tmp/arbitron/signer.sock';
  const hasKey = Boolean(env.EXECUTOR_PRIVATE_KEY || env.SIGNER_KMS_KEY_ID);
  const backend = env.SIGNER_KMS_KEY_ID ? 'kms' : 'local-key'; // read now: signer vars are wiped below
  const dryRun = env.DRY_RUN !== 'false' && env.DRY_RUN !== '0';
  if (!hasKey && !dryRun) throw new Error('DRY_RUN=false but no EXECUTOR_PRIVATE_KEY / SIGNER_KMS_KEY_ID configured');

  // 1. split the environment
  const { signerSettings, engineEnv } = splitEnv(env, socketPath);
  for (const k of Object.keys(env)) if (isSignerVar(k)) delete process.env[k];

  const signerIds = userIds('signer');
  const engineIds = userIds('engine');
  const children: ChildProcess[] = [];
  let stopping = false;
  const stopAll = (code: number, why: string) => {
    if (stopping) return;
    stopping = true;
    log('stopping', { why, code });
    for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
    setTimeout(() => process.exit(code), 5_000).unref();
    Promise.all(children.map((c) => (c.exitCode !== null ? null : new Promise((r) => c.once('exit', r))))).then(() => process.exit(code));
  };
  const watch = (name: string, c: ChildProcess) => {
    children.push(c);
    c.once('exit', (code, sig) => stopAll(stopping ? 0 : 1, `${name} exited (${code ?? sig})`));
  };
  process.once('SIGTERM', () => stopAll(0, 'SIGTERM'));
  process.once('SIGINT', () => stopAll(0, 'SIGINT'));

  // Persistent state dir (Railway volume) must be writable by the engine.
  if (engineEnv.CB_STATE_DIR && engineIds.uid !== undefined) {
    mkdirSync(engineEnv.CB_STATE_DIR, { recursive: true });
    chownSync(engineEnv.CB_STATE_DIR, engineIds.uid, engineIds.gid!);
  }

  // 2. signer
  if (hasKey) {
    const dir = dirname(socketPath);
    mkdirSync(dir, { recursive: true });
    if (signerIds.uid !== undefined) {
      chownSync(dir, signerIds.uid, signerIds.gid!); // group = shared "arbitron" group (Dockerfile)
      chmodSync(dir, 0o750);
    }
    const signer = spawn(process.execPath, [...nodeArgs, join(here, 'signer', `signerDaemon${ext}`)], {
      env: { PATH: env.PATH, NODE_ENV: env.NODE_ENV, LOG_LEVEL: env.LOG_LEVEL, SIGNER_ENV_FROM: 'stdin' },
      stdio: ['pipe', 'inherit', 'inherit'],
      ...signerIds,
    });
    watch('signer', signer);
    signer.stdin!.end(JSON.stringify(signerSettings));
    for (const k of Object.keys(signerSettings)) delete signerSettings[k];
    if (!(await waitForFile(socketPath, 15_000))) return stopAll(1, 'signer socket did not appear');
    log('signer up', { backend });
  } else {
    log('no signing key configured: engine only (dry-run / watch-only)');
  }

  // 3. engine
  const engine = spawn(process.execPath, [...nodeArgs, join(here, `main${ext}`)], { env: engineEnv, stdio: 'inherit', ...engineIds });
  watch('engine', engine);
  log('engine up', { dryRun });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((e) => {
    log('launcher failed', { err: (e as Error).message });
    process.exit(1);
  });
}
