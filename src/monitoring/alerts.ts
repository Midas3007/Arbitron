/**
 * Operational alerts (field notes §6): Telegram and/or a generic webhook. This module only sends.
 * The control panel (telegramControl.ts) is the one inbound path, and it can only read and pause / resume.
 *
 * - Each alert has a key; the same key is sent at most once per `cooldownMs` (no floods).
 * - Message text never includes URLs, keys or RPC endpoints; the bot token lives only in the URL
 *   this module builds and is never logged (errors are reported without the URL).
 * - Sending is fire-and-forget with a short timeout: a slow Telegram can't stall anything.
 */
import type { Logger } from '../utils/logger.js';

export type AlertLevel = 'info' | 'warn' | 'critical';

export interface AlerterOptions {
  telegramToken?: string;
  telegramChatId?: string;
  webhookUrl?: string;
  logger: Logger;
  cooldownMs?: number;
  timeoutMs?: number;
  /** Injectable for tests. */
  fetch?: typeof fetch;
  clock?: () => number;
}

const ICON: Record<AlertLevel, string> = { info: 'ℹ️', warn: '⚠️', critical: '🛑' };

export class Alerter {
  private readonly last = new Map<string, number>();
  private readonly fetch: typeof fetch;
  private readonly clock: () => number;
  readonly enabled: boolean;
  sent = 0;
  failed = 0;

  constructor(private readonly o: AlerterOptions) {
    this.fetch = o.fetch ?? fetch;
    this.clock = o.clock ?? Date.now;
    this.enabled = Boolean((o.telegramToken && o.telegramChatId) || o.webhookUrl);
  }

  /** Sends unless the same key was sent within the cooldown. Returns whether it was sent. */
  send(key: string, level: AlertLevel, rawText: string, opts: { force?: boolean } = {}): boolean {
    const text = redact(rawText);
    const now = this.clock();
    const prev = this.last.get(key);
    if (!opts.force && prev !== undefined && now - prev < (this.o.cooldownMs ?? 30 * 60_000)) return false;
    this.last.set(key, now);
    this.o.logger[level === 'info' ? 'info' : level === 'warn' ? 'warn' : 'error']({ alert: key }, text);
    if (!this.enabled) return false;
    void this.deliver(`${ICON[level]} Arbitron: ${text}`);
    return true;
  }

  /** Clears a key so the next problem of this kind alerts immediately (e.g. after recovery). */
  clear(key: string): void {
    this.last.delete(key);
  }

  private async deliver(text: string): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    if (this.o.telegramToken && this.o.telegramChatId) {
      jobs.push(
        this.post(`https://api.telegram.org/bot${this.o.telegramToken}/sendMessage`, { chat_id: this.o.telegramChatId, text, disable_web_page_preview: true }, 'telegram'),
      );
    }
    if (this.o.webhookUrl) jobs.push(this.post(this.o.webhookUrl, { text, content: text }, 'webhook'));
    await Promise.all(jobs);
  }

  private async post(url: string, body: unknown, label: string): Promise<void> {
    try {
      const res = await this.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 5_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.sent++;
    } catch (e) {
      this.failed++;
      // Never log the URL: the Telegram one contains the bot token.
      this.o.logger.warn({ channel: label, err: (e as Error).name === 'TimeoutError' ? 'timeout' : (e as Error).message.split('\n')[0]?.replace(/https?:\/\/\S+/g, '<url>') }, 'alert delivery failed');
    }
  }
}

/** Removes anything URL-shaped (a private RPC URL can carry an API key) and long hex secrets. */
export function redact(text: string): string {
  return text.replace(/\b(?:https?|wss?):\/\/\S+/gi, '<url>').replace(/0x[0-9a-fA-F]{64}\b/g, '<hex64>');
}

/**
 * Heartbeat: GETs `url` every `everyMs` while the process is healthy. Point it at a free
 * dead-man's-switch service (e.g. healthchecks.io); that service alerts you when pings stop,
 * which is the only way to learn the bot is down — a dead bot can't send its own alert.
 */
export function startHeartbeat(url: string, everyMs: number, healthy: () => boolean, logger: Logger, f: typeof fetch = fetch): () => void {
  const t = setInterval(() => {
    if (!healthy()) return;
    f(url, { signal: AbortSignal.timeout(5_000) }).catch(() => logger.debug('heartbeat ping failed'));
  }, everyMs);
  t.unref?.();
  return () => clearInterval(t);
}
