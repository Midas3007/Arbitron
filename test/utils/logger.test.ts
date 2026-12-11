import { describe, expect, it } from 'vitest';
import { toCsvLine } from '../../src/monitoring/ledger.js';
import { createLogger, scrubUrls } from '../../src/utils/logger.js';

describe('URL scrubbing (API keys never reach logs)', () => {
  it('keeps scheme and host, drops path, query and credentials', () => {
    expect(scrubUrls('HTTP request failed. URL: https://base-mainnet.g.alchemy.com/v2/SECRETKEY123 Request body: {}')).toBe(
      'HTTP request failed. URL: <https://base-mainnet.g.alchemy.com/…> Request body: {}',
    );
    expect(scrubUrls('wss://user:pass@node.example.io/ws?key=abc')).toBe('<wss://node.example.io/…>');
    expect(scrubUrls('no urls here')).toBe('no urls here');
  });

  it('scrubs every string field of a log record, including nested and Error values; bigint and cycles are safe', () => {
    const lines: string[] = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string) => (lines.push(String(chunk)), true)) as typeof process.stdout.write;
    try {
      const log = createLogger('test', 'info');
      const cyc: Record<string, unknown> = { a: 1 };
      cyc.self = cyc;
      const shared = { x: 1 };
      log.info({ err: 'fetch https://rpc.example.com/KEY failed', nested: { e: new Error('at wss://ws.example.com/KEY2') }, wei: 10n ** 20n, cyc, s1: shared, s2: shared }, 'x');
    } finally {
      process.stdout.write = orig;
    }
    const out = lines.join('');
    expect(out).not.toContain('KEY');
    expect(out).toContain('<https://rpc.example.com/…>');
    const rec = JSON.parse(out.trim().split('\n').pop()!);
    expect(rec.wei).toBe('100000000000000000000');
    expect(rec.cyc.self).toBe('[circular]');
    expect(rec.s2).toEqual({ x: 1 });
  });

  it('ledger CSV cells are scrubbed too', () => {
    expect(toCsvLine({ reason: 'assessment failed: https://rpc.example.com/KEY' } as never)).not.toContain('KEY');
  });
});
