/**
 * Telegram control panel: read-only views plus pause / resume of live sending.
 *
 * What it can do, and nothing else:
 *   /status  /today  /last  /wallet   read-only
 *   /pause                            creates the kill file: no new live trades (fail-safe direction)
 *   /resume                           removes it and clears a latched circuit-breaker halt (lost-nonce
 *                                     or fault rate), after a second tap within 60 s; can be switched
 *                                     off with TELEGRAM_ALLOW_RESUME=false. Daily caps still apply.
 * It cannot move funds, change a setting, or reach the signing key: the engine process holds no
 * key, and no command here takes an amount, an address or a setting.
 *
 * Only messages from TELEGRAM_CHAT_ID are answered; everything else is ignored without a reply.
 * Messages sent while the bot was down are dropped at start, so a stale /resume never fires.
 * Uses long polling (getUpdates): no public URL or open port is needed.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Logger } from '../utils/logger.js';
import { redact } from './alerts.js';
import { dryRunLines, hhmm, usd } from './summary.js';
import type { DayTotals, RecentTry } from './tradeMonitor.js';

export interface ChainView {
  key: string;
  mode: string;
  /** One short paragraph: data freshness, wallet, breaker. */
  status(): string;
  today(): DayTotals;
  recent(): readonly RecentTry[];
  /** A latched circuit-breaker halt on this chain, if any (what /resume can clear). */
  latched?(): string | undefined;
  /** Clears a latched circuit-breaker halt. Daily gas / drawdown caps still apply. */
  resetBreaker?(): void;
}

export interface ControlOptions {
  token: string;
  chatId: string;
  chains: readonly ChainView[];
  killFile: string;
  /** LIVE=0 in the environment: /resume can't override it. */
  liveEnvOff: boolean;
  allowResume: boolean;
  logger: Logger;
  fetch?: typeof fetch;
  clock?: () => number;
}

const KEYBOARD = {
  keyboard: [[{ text: '/status' }, { text: '/today' }, { text: '/last' }], [{ text: '/pause' }, { text: '/resume' }, { text: '/help' }]],
  resize_keyboard: true,
  is_persistent: true,
};

const COMMANDS = [
  { command: 'status', description: 'Is it running, data fresh, gas wallet' },
  { command: 'today', description: "Today's numbers so far, incl. would-execute" },
  { command: 'last', description: 'Last 10 would-execute / trades' },
  { command: 'pause', description: 'Stop sending live trades' },
  { command: 'resume', description: 'Start sending live trades again' },
  { command: 'help', description: 'What each button does' },
];

const HELP = [
  'Arbitron control panel.',
  '/status – running? data fresh? gas wallet, paused or halted',
  '/today – today so far, including what it would have executed',
  '/last – the last 10 would-execute lines or trades',
  '/pause – stop sending live trades (dry-run checks keep going). Survives restarts.',
  '/resume – allow live trades again and clear a circuit-breaker halt (asks you to confirm)',
  'This chat can only pause, resume and read. It cannot move money or change settings.',
].join('\n');

export class TelegramControl {
  private offset = 0;
  private stopped = false;
  private resumeAskedAt?: number;
  private readonly fetch: typeof fetch;
  private readonly clock: () => number;
  private conflictWarned = false;

  constructor(private readonly o: ControlOptions) {
    this.fetch = o.fetch ?? fetch;
    this.clock = o.clock ?? Date.now;
  }

  paused(): boolean {
    return existsSync(this.o.killFile);
  }

  start(): void {
    void this.loop();
  }

  stop(): void {
    this.stopped = true;
  }

  private async loop(): Promise<void> {
    await this.api('setMyCommands', { commands: COMMANDS }).catch(() => undefined);
    // Drop anything sent while we were down: ask for the newest update only and start after it.
    while (!this.stopped) {
      try {
        const last = await this.api<{ update_id: number }[]>('getUpdates', { offset: -1, timeout: 0 });
        this.offset = last.length ? last[last.length - 1]!.update_id + 1 : 0;
        break;
      } catch (e) {
        await this.backoff(e);
      }
    }
    while (!this.stopped) {
      try {
        const updates = await this.api<Update[]>('getUpdates', { offset: this.offset, timeout: 25, allowed_updates: ['message'] }, 35_000);
        for (const u of updates) {
          this.offset = u.update_id + 1;
          const m = u.message;
          if (!m?.text || String(m.chat?.id) !== this.o.chatId) continue;
          const reply = await this.handle(m.text).catch((e) => `Error: ${redact((e as Error).message).slice(0, 200)}`);
          await this.api('sendMessage', { chat_id: this.o.chatId, text: reply, disable_web_page_preview: true, reply_markup: KEYBOARD }).catch((e) => this.warn(e));
        }
      } catch (e) {
        await this.backoff(e);
      }
    }
  }

  /** Answers one command. Public for tests. */
  async handle(raw: string): Promise<string> {
    const cmd = raw.trim().split(/\s+/)[0]!.toLowerCase().replace(/@\S+$/, '');
    switch (cmd) {
      case '/start':
      case '/help':
      case '/menu':
        return HELP;
      case '/status':
        return this.statusText();
      case '/today':
        return this.o.chains.map((c) => todayText(c)).join('\n\n');
      case '/last':
        return this.lastText();
      case '/pause':
        return this.pause();
      case '/resume':
        return this.askResume();
      case '/confirm_resume':
        return this.resume();
      default:
        return `Unknown command. ${HELP}`;
    }
  }

  private trading(): string {
    if (this.o.liveEnvOff) return 'Live sending: OFF (LIVE=0 in Railway variables)';
    if (this.paused()) return 'Live sending: PAUSED from Telegram (/resume to start again)';
    return 'Live sending: allowed';
  }

  private statusText(): string {
    const anyLive = this.o.chains.some((c) => c.mode === 'live');
    const head = anyLive ? this.trading() : `${this.trading()} (all chains are in dry-run, so nothing is sent either way)`;
    return [head, ...this.o.chains.map((c) => `${c.key} – ${c.mode}\n${c.status()}`)].join('\n\n');
  }

  private lastText(): string {
    const all = this.o.chains.flatMap((c) => c.recent().map((r) => ({ ...r, chain: c.key })));
    all.sort((a, b) => b.at - a.at);
    if (!all.length) return 'Nothing yet today: no would-execute and no trades since the last restart.';
    return all
      .slice(0, 10)
      .map((r) => {
        const what = r.status === 'dry-run' ? 'would execute' : r.revert ? `sent, lost (${r.revert})` : 'sent, won';
        const sz = r.sizeUsd === undefined ? '' : ` size $${Math.round(r.sizeUsd).toLocaleString('en-US')}`;
        return `${hhmm(r.at)} ${r.chain} ${what}: net ${usd(r.netUsd)}${sz}\n  ${r.route}${r.tx ? `\n  tx ${r.tx}` : ''}`;
      })
      .join('\n');
  }

  private pause(): string {
    if (this.paused()) return 'Already paused.';
    mkdirSync(dirname(this.o.killFile), { recursive: true });
    writeFileSync(this.o.killFile, `paused from Telegram at ${new Date(this.clock()).toISOString()}\n`);
    this.o.logger.warn('live sending paused from Telegram');
    return 'Paused. No new live trades on any chain from now on (a trade already sent still finishes). Dry-run checks and alerts keep running. This survives restarts. /resume to start again.';
  }

  private latches(): string[] {
    return this.o.chains.flatMap((c) => {
      const l = c.latched?.();
      return l ? [`${c.key}: ${l}`] : [];
    });
  }

  private askResume(): string {
    if (this.o.liveEnvOff) return 'LIVE=0 is set in Railway variables; change it there to resume. Telegram cannot override it.';
    const latches = this.latches();
    if (!this.paused() && !latches.length) return 'Not paused and no circuit-breaker halt: live sending is already allowed.';
    if (!this.o.allowResume) return 'Resuming from Telegram is switched off (TELEGRAM_ALLOW_RESUME=false). Resume from Railway instead.';
    this.resumeAskedAt = this.clock();
    const what = latches.length ? `\nThis also clears the circuit-breaker halt:\n${latches.join('\n')}` : '';
    return `Resume live trading? The bot will send trades again, within all its usual limits.${what}\nTap /confirm_resume within 60 seconds to confirm.`;
  }

  private resume(): string {
    const asked = this.resumeAskedAt;
    this.resumeAskedAt = undefined;
    if (!this.o.allowResume || this.o.liveEnvOff) return this.askResume();
    if (asked === undefined || this.clock() - asked > 60_000) return 'No resume pending (or it expired). Send /resume first.';
    rmSync(this.o.killFile, { force: true });
    for (const c of this.o.chains) c.resetBreaker?.();
    this.o.logger.warn('live sending resumed from Telegram');
    return 'Resumed. Live trades are allowed again (circuit-breaker limits still apply).';
  }

  private async api<T = unknown>(method: string, body: unknown, timeoutMs = 10_000): Promise<T> {
    const res = await this.fetch(`https://api.telegram.org/bot${this.o.token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; error_code?: number };
    if (!res.ok || !json.ok) throw Object.assign(new Error(`telegram ${method} HTTP ${res.status}`), { code: json.error_code ?? res.status });
    return json.result as T;
  }

  private warn(e: unknown): void {
    // Never log the URL: it contains the bot token.
    this.o.logger.warn({ err: redact((e as Error).message ?? String(e)).split('\n')[0] }, 'telegram control: request failed');
  }

  private async backoff(e: unknown): Promise<void> {
    if ((e as { code?: number }).code === 409) {
      // Another copy of the bot is polling with the same token (two replicas, or an old deploy).
      if (!this.conflictWarned) this.o.logger.warn('telegram control: another process is reading this bot; retrying');
      this.conflictWarned = true;
    } else this.warn(e);
    await new Promise((r) => setTimeout(r, 5_000).unref?.());
  }
}

interface Update {
  update_id: number;
  message?: { text?: string; chat?: { id: number | string } };
}

function todayText(c: ChainView): string {
  const d = c.today();
  const lines = [`${c.key} today (${d.day}, ${c.mode}), so far:`];
  if (c.mode === 'dry-run' || d.dryRuns > 0) lines.push(...dryRunLines(d, 3));
  if (d.sent > 0 || c.mode === 'live') {
    lines.push(`Live: ${d.wins} won of ${d.sent} sent. Net ${usd(d.netUsd)} (gross ${usd(d.grossUsd)}, gas+tips ${usd(d.costUsd)}).`);
  }
  const ended = Object.entries(d.ended)
    .sort((a, b) => b[1]! - a[1]!)
    .slice(0, 4)
    .map(([k, v]) => `${k} ${v}`);
  if (ended.length) lines.push(`Tries not sent: ${ended.join(', ')}.`);
  return lines.join('\n');
}
