import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TelegramControl, type ChainView } from '../../src/monitoring/telegramControl.js';
import { TradeMonitor } from '../../src/monitoring/tradeMonitor.js';
import { nullLogger } from '../../src/utils/logger.js';
import type { PublicClient } from 'viem';

function setup(o: { liveEnvOff?: boolean; allowResume?: boolean; mode?: string } = {}) {
  let now = Date.parse('2026-12-11T14:00:00Z');
  const killFile = join(mkdtempSync(join(tmpdir(), 'arbitron-tg-')), 'sub', 'KILL');
  const monitor = new TradeMonitor({ chain: 'base', inner: { submit: async () => ({ status: 'skipped', reason: 'x' }) }, client: {} as PublicClient, logger: nullLogger, clock: () => now });
  monitor.recent.push({ at: now - 60_000, status: 'dry-run', route: 'WETH-[uniV3]->USDC', sizeUsd: 2500, netUsd: 3.21 });
  const view: ChainView = { key: 'base', mode: o.mode ?? 'live', status: () => 'Data: fine', today: () => monitor.today, recent: () => monitor.recent };
  const calls: string[] = [];
  const c = new TelegramControl({
    token: 't',
    chatId: '42',
    chains: [view],
    killFile,
    liveEnvOff: o.liveEnvOff ?? false,
    allowResume: o.allowResume ?? true,
    logger: nullLogger,
    clock: () => now,
    fetch: (async (url: string) => {
      calls.push(url);
      return new Response('{}');
    }) as unknown as typeof fetch,
  });
  return { c, view, killFile, advance: (ms: number) => (now += ms), calls };
}

describe('Telegram control panel', () => {
  it('/resume clears a latched circuit-breaker halt even when not paused (audit M1)', async () => {
    const { c, view, advance } = setup();
    let latch: string | undefined = 'fault rate 40% over last 20 trades';
    view.latched = () => latch;
    view.resetBreaker = () => (latch = undefined);
    const ask = await c.handle('/resume');
    expect(ask).toContain('circuit-breaker halt');
    expect(ask).toContain('fault rate 40%');
    advance(1_000);
    expect(await c.handle('/confirm_resume')).toContain('Resumed');
    expect(latch).toBeUndefined();
    expect(await c.handle('/resume')).toContain('Not paused');
  });

  it('pauses by creating the kill file, and resumes only after a confirm within 60 s', async () => {
    const { c, killFile, advance } = setup();
    expect(await c.handle('/status')).toContain('Live sending: allowed');
    expect(await c.handle('/resume')).toContain('Not paused');
    expect(await c.handle('/pause')).toContain('Paused');
    expect(existsSync(killFile)).toBe(true);
    expect(await c.handle('/status')).toContain('PAUSED');
    expect(await c.handle('/confirm_resume')).toContain('No resume pending');
    expect(await c.handle('/resume')).toContain('/confirm_resume');
    advance(61_000);
    expect(await c.handle('/confirm_resume')).toContain('expired');
    expect(existsSync(killFile)).toBe(true);
    await c.handle('/resume');
    advance(5_000);
    expect(await c.handle('/confirm_resume@arbitron_bot')).toContain('Resumed');
    expect(existsSync(killFile)).toBe(false);
  });

  it('cannot resume when switched off or when LIVE=0', async () => {
    const off = setup({ allowResume: false });
    await off.c.handle('/pause');
    expect(await off.c.handle('/resume')).toContain('switched off');
    expect(await off.c.handle('/confirm_resume')).toContain('switched off');
    expect(existsSync(off.killFile)).toBe(true);
    const env = setup({ liveEnvOff: true });
    await env.c.handle('/pause');
    expect(await env.c.handle('/resume')).toContain('LIVE=0');
  });

  it('shows the last would-execute lines and today in dry-run', async () => {
    const { c } = setup({ mode: 'dry-run' });
    expect(await c.handle('/last')).toContain('13:59 base would execute: net $3.21 size $2,500');
    expect(await c.handle('/today')).toContain('Would execute: none found');
    expect(await c.handle('/status')).toContain('all chains are in dry-run');
    expect(await c.handle('hello')).toContain('Unknown command');
  });
});
