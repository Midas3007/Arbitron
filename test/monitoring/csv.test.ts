import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appendCsv } from '../../src/monitoring/csv.js';

describe('appendCsv', () => {
  it('writes the header once even when two chains start the same file at the same moment', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'csv-')), 'sub', 'trades.csv');
    await Promise.all([appendCsv(file, 'a,b', '1,base\n'), appendCsv(file, 'a,b', '2,arbitrum\n'), appendCsv(file, 'a,b', '3,base\n')]);
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    expect(lines.filter((l) => l === 'a,b')).toHaveLength(1);
    expect(lines[0]).toBe('a,b');
    expect(lines).toHaveLength(4);
  });

  it('many concurrent writes land in call order, header first', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'csv-')), 'deep', 'er', 'race.csv');
    await Promise.all(Array.from({ length: 50 }, (_, i) => appendCsv(file, 'n', `${i}\n`)));
    expect(readFileSync(file, 'utf8').trim().split('\n')).toEqual(['n', ...Array.from({ length: 50 }, (_, i) => String(i))]);
  });
});
