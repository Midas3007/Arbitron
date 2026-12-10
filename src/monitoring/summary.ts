/** Plain-language daily summary for Telegram (field notes §6: one a day, numbers only, no commands). */
import type { DayTotals } from './tradeMonitor.js';

const usd = (x: number) => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;

export function formatDaily(chain: string, mode: string, d: DayTotals, extra: { walletEth?: number; race?: string } = {}): string {
  const lines = [`${chain} daily summary ${d.day} (${mode})`];
  if (mode === 'dry-run' || d.dryRuns > 0) {
    lines.push(`Would have executed ${d.dryRuns} trades, simulated net ${usd(d.dryRunNetUsd)} (nothing was sent).`);
  }
  if (d.sent > 0) {
    lines.push(`Trades: ${d.wins} won of ${d.sent} sent. Net ${usd(d.netUsd)} (gross ${usd(d.grossUsd)}, gas+tips ${usd(d.costUsd)}).`);
    if (d.wins) lines.push(`Best win ${usd(d.bestWinUsd)}.`);
    const r = d.reverts;
    if (r['beaten-at-check'] + r['reverted-after-swap'] + r.cancelled > 0) {
      lines.push(`Lost races: ${r['beaten-at-check']} stopped cheaply at the price check, ${r['reverted-after-swap']} after swapping, ${r.cancelled} cancelled.`);
    }
    const top = Object.entries(d.byRoute)
      .sort((a, b) => b[1].netUsd - a[1].netUsd)
      .slice(0, 3)
      .map(([k, v]) => `${k} ${usd(v.netUsd)} (${v.wins} wins)`);
    if (top.length) lines.push(`Top routes: ${top.join('; ')}.`);
  } else if (mode === 'live') {
    lines.push('No trades sent.');
  }
  const ended = Object.entries(d.ended)
    .sort((a, b) => b[1]! - a[1]!)
    .map(([k, v]) => `${k} ${v}`);
  if (ended.length) lines.push(`Tries not sent: ${ended.join(', ')}.`);
  if (d.stuck || d.sendFailed) lines.push(`Problems: ${d.stuck} stuck, ${d.sendFailed} failed to send.`);
  if (extra.race) lines.push(extra.race);
  if (extra.walletEth !== undefined) lines.push(`Gas wallet: ${extra.walletEth.toFixed(4)} ETH.`);
  return lines.join('\n');
}
