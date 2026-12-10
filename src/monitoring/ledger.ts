/**
 * Per-trade ledger (field notes §6): one CSV row per trade sent (and per dry-run "would execute"),
 * one file per UTC day under LEDGER_DIR. This file drives tuning: gross, base gas, tip, L1 fee,
 * net, cost as % of gross, gwei bid, route, revert class and the timing breakdown.
 */
import { appendFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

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
  const s = typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(4)) : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsvLine(row: LedgerRow): string {
  return LEDGER_COLUMNS.map((c) => cell(row[c])).join(',') + '\n';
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

  /** Appends in order; never throws into the trading path. */
  record(row: LedgerRow, at = new Date()): Promise<void> {
    const file = this.fileFor(at);
    this.chain = this.chain
      .then(async () => {
        await mkdir(this.dir, { recursive: true });
        const header = existsSync(file) ? '' : LEDGER_COLUMNS.join(',') + '\n';
        await appendFile(file, header + toCsvLine({ time: at.toISOString(), ...row }));
      })
      .catch((e: Error) => this.onError(e));
    return this.chain;
  }
}
