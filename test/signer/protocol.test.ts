import { describe, expect, it } from 'vitest';
import { LineDecoder } from '../../src/signer/protocol.js';

describe('LineDecoder', () => {
  it('splits frames across chunks', () => {
    const d = new LineDecoder(100);
    expect(d.push('{"a":')).toEqual([]);
    expect(d.push('1}\n{"b":2}\n')).toEqual(['{"a":1}', '{"b":2}']);
  });
  it('rejects an oversized frame even when it arrives whole in one chunk', () => {
    const d = new LineDecoder(100);
    expect(() => d.push(`${'x'.repeat(101)}\n`)).toThrow(/too large/);
    expect(d.push('ok\n')).toEqual(['ok']); // buffer reset
  });
  it('rejects an oversized partial frame', () => {
    expect(() => new LineDecoder(100).push('x'.repeat(101))).toThrow(/too large/);
  });
});
