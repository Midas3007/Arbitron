/**
 * Per-trade ledger (field notes §6): one CSV row per trade sent (and per dry-run "would execute"),
 * one file per UTC day under LEDGER_DIR. This file drives tuning: gross, base gas, tip, L1 fee,
 * net, cost as % of gross, gwei bid, route, revert class and the timing breakdown.
 */
import { scrubUrls } from '../utils/logger.js';
import { appendCsv } from './csv.js';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';

export const LEDGER_COLUMNS = [
  'time',
  'chain',
  'id',
  'status',
  'strategy',
  'route',
  'flashSource',
  'flashToken',
  'amountUsd',
  'block',
  'tx',
  'grossUsd',
  'baseGasUsd',
  'tipUsd',
  'l1FeeUsd',
  'netUsd',
  'costPctGross',
  'tipGwei',
  'gasUsed',
  'checked',
  'revert',
  'reason',
  'predictedNetUsd',
  'dataAgeMs',
  'pickToSubmitMs',
  'assessMs',
  'signMs',
  'sendToLandedMs',
  'pickToLandedMs',
  'blockAtSend',
  'blockLanded',
  'headLagMs',
] as const;

export type LedgerRow = Partial<Record<(typeof LEDGER_COLUMNS)[number], string | number | bigint | boolean | undefined>>;

const cell = (v: unknown): string => {
  if (v === undefined || v === null) return '';
  const s = typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(4)) : scrubUrls(String(v));
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsvLine(row: LedgerRow): string {
  return LEDGER_COLUMNS.map((c) => cell(row[c])).join(',') + '\n';
}

/** Parses the ledger's own CSV (quoted cells with "" escapes). */
export function parseLedgerCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (q) {
      if (ch === '"' && text[i + 1] === '"') (cur += '"'), i++;
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') row.push(cur), (cur = '');
    else if (ch === '\n') {
      row.push(cur);
      rows.push(row);
      (row = []), (cur = '');
    } else cur += ch;
  }
  if (cur || row.length) row.push(cur), rows.push(row);
  const [head, ...body] = rows;
  if (!head) return [];
  return body.filter((r) => r.length === head.length).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]!])));
}

export class TradeLedger {
  private chain: Promise<void> = Promise.resolve();
  constructor(
    private readonly dir: string,
    private readonly onError: (e: Error) => void = () => undefined,
  ) {}

  fileFor(date: Date): string {
    return join(this.dir, `trades-${date.toISOString().slice(0, 10)}.csv`);
  }

  /** One UTC day's rows; [] if the file doesn't exist (e.g. no persistent disk). Never throws. */
  async readDay(date: Date): Promise<Record<string, string>[]> {
    try {
      return parseLedgerCsv(await readFile(this.fileFor(date), 'utf8'));
    } catch {
      return [];
    }
  }

  /** Appends in order; never throws into the trading path. */
  record(row: LedgerRow, at = new Date()): Promise<void> {
    const file = this.fileFor(at);
    this.chain = this.chain
      .then(async () => {
        await appendCsv(file, LEDGER_COLUMNS.join(','), toCsvLine({ time: at.toISOString(), ...row }));
      })
      .catch((e: Error) => this.onError(e));
    return this.chain;
  }
}
