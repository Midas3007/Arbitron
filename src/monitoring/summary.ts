/** Plain-language daily summary for Telegram (field notes §6: one a day, numbers only). */
import type { DayTotals } from './tradeMonitor.js';

export const usd = (x: number) => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;
export const hhmm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
const size = (x?: number) => (x === undefined ? '' : ` on a $${Math.round(x).toLocaleString('en-US')} trade`);

/**
 * The "would execute" part. A gap nobody takes repeats on every block, so the raw count and sum
 * overstate it; the headline counts each opportunity once, at its best simulated net.
 */
export function dryRunLines(d: DayTotals, top = 5): string[] {
  if (d.dryRuns === 0) return ['Would execute: none found (nothing was sent).'];
  const lines = [
    `Would execute: ${d.dryOpps} separate opportunities, simulated net ${usd(d.dryOppNetUsd)} if we had won every one (nothing was sent).`,
    `(${d.dryRuns} "would execute" lines in total: the same gap repeats each block until someone takes it.)`,
  ];
  const routes = Object.entries(d.dryByRoute).sort((a, b) => b[1].netUsd - a[1].netUsd);
  const best = routes.reduce<[string, DayTotals['dryByRoute'][string]] | undefined>((m, e) => (!m || e[1].bestUsd > m[1].bestUsd ? e : m), undefined);
  if (best) lines.push(`Best single: ${usd(best[1].bestUsd)}${size(best[1].bestSizeUsd)} at ${hhmm(best[1].bestAt)} UTC, ${best[0]}.`);
  const shown = routes.slice(0, top).map(([k, v]) => `• ${k}: ${v.opps}× ${usd(v.netUsd)} (best ${usd(v.bestUsd)})`);
  if (shown.length) lines.push('Top routes:', ...shown);
  if (routes.length > top) lines.push(`…and ${routes.length - top} more routes.`);
  return lines;
}

export function formatDaily(chain: string, mode: string, d: DayTotals, extra: { walletEth?: number; race?: string; potPct?: number; weekly?: string } = {}): string {
  const lines = [`${chain} daily summary ${d.day} (${mode})`];
  if (mode === 'dry-run' || d.dryRuns > 0) lines.push(...dryRunLines(d));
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
    // Bookkeeping only (field notes §7): no money moves.
    if (extra.potPct && d.netUsd > 0) lines.push(`Running-costs pot: ${usd((d.netUsd * extra.potPct) / 100)} of today's net (${extra.potPct}%) counts as set aside for gas and hosting. Nothing was moved.`);
  } else if (mode === 'live') {
    lines.push('No trades sent.');
  }
  const ended = Object.entries(d.ended)
    .sort((a, b) => b[1]! - a[1]!)
    .map(([k, v]) => `${k} ${v}`);
  if (ended.length) lines.push(`Tries not sent: ${ended.join(', ')}.`);
  if (d.stuck || d.sendFailed) lines.push(`Problems: ${d.stuck} stuck, ${d.sendFailed} failed to send.`);
  if (extra.race) lines.push(extra.race);
  if (extra.weekly) lines.push(extra.weekly);
  if (extra.walletEth !== undefined) lines.push(`Gas wallet: ${extra.walletEth.toFixed(4)} ETH.`);
  return lines.join('\n');
}
