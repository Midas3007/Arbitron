/**
 * pino logger factory. JSON to stdout in production; pretty output when LOG_PRETTY=1.
 * Every process tags its records with `proc` so the signer's audit trail and the engine's
 * logs can share a sink without ambiguity.
 */
import pino, { type Logger } from 'pino';

export type { Logger };

const URL_RE = /\b(?:https?|wss?):\/\/[^\s"'<>]+/gi;

/**
 * URLs keep only scheme and host: RPC providers put the API key in the path (or query), so the
 * host still says which provider failed while the key never reaches a log (field notes rule).
 */
export function scrubUrls(text: string): string {
  return text.replace(URL_RE, (u) => {
    const m = /^([a-z]+:\/\/)([^/?#@]*@)?([^/?#:]+)/i.exec(u);
    return m ? `<${m[1]}${m[3]}/…>` : '<url>';
  });
}

/** One pass over a log record: bigint -> string, URLs scrubbed, Errors flattened, cycles cut. */
function clean(v: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (typeof v === 'string') return v.includes('://') ? scrubUrls(v) : v;
  if (typeof v === 'bigint') return v.toString();
  if (v === null || typeof v !== 'object') return v;
  if (seen.has(v) || depth > 8) return '[circular]';
  seen.add(v);
  let out: unknown;
  if (v instanceof Error) out = { type: v.name, message: clean(v.message, seen, depth + 1) };
  else if (Array.isArray(v)) out = v.map((x) => clean(x, seen, depth + 1));
  else {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) o[k] = clean(x, seen, depth + 1);
    out = o;
  }
  seen.delete(v); // only true cycles are cut; the same object twice is fine
  return out;
}

export function createLogger(proc: string, level = process.env.LOG_LEVEL ?? 'info'): Logger {
  const pretty = process.env.LOG_PRETTY === '1';
  return pino({
    level,
    base: { proc },
    timestamp: pino.stdTimeFunctions.isoTime,
    // bigint is common in this codebase (wei amounts); pino would otherwise throw on it.
    formatters: { log: (obj) => clean(obj) as Record<string, unknown> },
    redact: { paths: ['privateKey', '*.privateKey', 'secret', '*.secret', 'authorization', '*.authorization'], censor: '[redacted]' },
    ...(pretty ? { transport: { target: 'pino-pretty', options: { colorize: true } } } : {}),
  });
}

/** Silent logger for tests. */
export const nullLogger: Logger = pino({ level: 'silent' });
