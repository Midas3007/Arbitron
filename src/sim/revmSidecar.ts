/**
 * Optional revm sidecar backend (SIM_BACKEND=revm).
 *
 * A local process keeps a revm instance in sync with the chain and answers simulations over a Unix
 * socket, saving the round trip to the RPC node (typically 50-150 ms -> a few ms). The sidecar
 * itself is not part of this repo; this is the client side and its protocol:
 *
 *   request  (one JSON object per line):
 *     {"id":1,"method":"simulate","params":{"from":"0x..","to":"0x..","data":"0x..","block":"latest"}}
 *   response (one JSON object per line):
 *     {"id":1,"result":{"success":true,"output":"0x..","gasUsed":"0x..","blockNumber":"0x.."}}
 *     {"id":1,"result":{"success":false,"output":"0x<revert data>"}}
 *     {"id":1,"error":{"message":"..."}}
 *
 * Safety: the sidecar can only make simulation faster, never riskier.
 *   - Any sidecar failure, timeout or malformed answer falls back to eth_call for that request.
 *   - A reply about a block older than the chain head (the sidecar is behind) falls back too.
 *   - Arbitrum folds the L1 data cost into gas, which a local EVM can't see: there the
 *     broadcaster would under-count costs, so this backend is never used on Arbitrum (see main).
 */
import { createConnection, type Socket } from 'node:net';
import { decodeErrorResult, decodeFunctionResult, type Hex } from 'viem';
import { UNIFIED_EXECUTOR_ABI } from '../core/executorAbi.js';
import type { Logger } from '../utils/logger.js';
import type { SimRequest, SimResult, Simulator } from './simulator.js';

/** Longest reply line accepted (a real answer is well under 1 KB plus the return data). */
const MAX_LINE_BYTES = 256 * 1024;

interface Pending {
  resolve: (v: SidecarReply | null) => void;
  timer: NodeJS.Timeout;
}

interface SidecarReply {
  success: boolean;
  output: Hex;
  gasUsed?: bigint;
  blockNumber?: bigint;
}

export interface RevmSidecarOptions {
  socketPath: string;
  /** Used whenever the sidecar can't answer in time. */
  fallback: Simulator;
  logger: Logger;
  /** Max wait for the sidecar before falling back (ms). */
  timeoutMs?: number;
  /** Current chain head, to reject answers from a sidecar that is behind. */
  head?: () => bigint | undefined;
}

export class RevmSidecarSimulator implements Simulator {
  readonly stats = { sidecar: 0, fallback: 0, timeouts: 0, behind: 0, errors: 0 };
  private sock: Socket | undefined;
  private buf = '';
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private connecting = false;
  private retryAt = 0;
  private closed = false;

  constructor(private readonly o: RevmSidecarOptions) {
    this.connect(); // connect early so the first trade doesn't pay for it
  }

  async simulate(req: SimRequest): Promise<SimResult> {
    if (req.preceding) return this.o.fallback.simulate(req); // the sidecar can't run a tx before ours
    const r = await this.ask(req);
    if (r) {
      const head = this.o.head?.();
      if (head !== undefined && r.blockNumber !== undefined && r.blockNumber < head) {
        this.stats.behind++;
      } else {
        const out = this.toResult(r);
        if (out) {
          this.stats.sidecar++;
          return out;
        }
      }
    }
    this.stats.fallback++;
    return this.o.fallback.simulate(req);
  }

  close(): void {
    this.closed = true;
    this.sock?.destroy();
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.resolve(null);
    }
    this.pending.clear();
  }

  private toResult(r: SidecarReply): SimResult | null {
    try {
      if (r.success) {
        if (r.gasUsed === undefined) return null;
        const profit = decodeFunctionResult({ abi: UNIFIED_EXECUTOR_ABI, functionName: 'execute', data: r.output }) as bigint;
        return { ok: true, profit, gasUsed: r.gasUsed, blockNumber: r.blockNumber };
      }
      try {
        const e = decodeErrorResult({ abi: UNIFIED_EXECUTOR_ABI, data: r.output });
        return { ok: false, error: `${e.errorName}(${(e.args ?? []).map(String).join(', ')})`, errorName: e.errorName };
      } catch {
        return { ok: false, error: `reverted (${r.output.slice(0, 10)})` };
      }
    } catch {
      this.stats.errors++;
      return null; // malformed answer: let eth_call decide
    }
  }

  private ask(req: SimRequest): Promise<SidecarReply | null> {
    const sock = this.connect();
    if (!sock) return Promise.resolve(null);
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.stats.timeouts++;
        resolve(null);
      }, this.o.timeoutMs ?? 150);
      this.pending.set(id, { resolve, timer });
      sock.write(`${JSON.stringify({ id, method: 'simulate', params: { from: req.from, to: req.to, data: req.data, block: req.blockTag ?? 'latest' } })}\n`);
    });
  }

  private connect(): Socket | undefined {
    if (this.sock && !this.connecting) return this.sock;
    if (this.closed || this.connecting || Date.now() < this.retryAt) return undefined;
    this.connecting = true;
    const s = createConnection(this.o.socketPath);
    s.setEncoding('utf8');
    s.on('connect', () => {
      this.connecting = false;
      this.sock = s;
      this.o.logger.info({ socket: this.o.socketPath }, 'revm sidecar connected');
    });
    s.on('data', (chunk: string) => this.onData(chunk));
    const down = (why: string) => {
      if (this.sock === s || this.connecting) {
        this.o.logger.warn({ why }, 'revm sidecar unavailable; using eth_call');
      }
      this.sock = undefined;
      this.connecting = false;
      this.retryAt = Date.now() + 5_000;
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.resolve(null);
        this.pending.delete(id);
      }
    };
    s.on('error', (e) => down(e.message));
    s.on('close', () => down('closed'));
    return undefined; // first request after (re)connect goes to eth_call
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0 || this.buf.length > MAX_LINE_BYTES) {
      if (nl < 0 || nl > MAX_LINE_BYTES) {
        // A misbehaving sidecar can't grow our memory: drop it; pending requests fall back to eth_call.
        this.stats.errors++;
        this.buf = '';
        this.sock?.destroy();
        return;
      }
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      let msg: { id?: number; result?: { success?: boolean; output?: string; gasUsed?: string; blockNumber?: string }; error?: unknown };
      try {
        msg = JSON.parse(line);
      } catch {
        this.stats.errors++;
        continue;
      }
      const p = msg.id === undefined ? undefined : this.pending.get(msg.id);
      if (!p) continue;
      this.pending.delete(msg.id!);
      clearTimeout(p.timer);
      const r = msg.result;
      if (!r || typeof r.success !== 'boolean' || typeof r.output !== 'string' || !r.output.startsWith('0x')) {
        this.stats.errors++;
        p.resolve(null);
        continue;
      }
      try {
        p.resolve({
          success: r.success,
          output: r.output as Hex,
          gasUsed: r.gasUsed === undefined ? undefined : BigInt(r.gasUsed),
          blockNumber: r.blockNumber === undefined ? undefined : BigInt(r.blockNumber),
        });
      } catch {
        this.stats.errors++;
        p.resolve(null);
      }
    }
  }
}
