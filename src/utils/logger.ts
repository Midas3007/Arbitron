/**
 * pino logger factory. JSON to stdout in production; pretty output when LOG_PRETTY=1.
 * Every process tags its records with `proc` so the signer's audit trail and the engine's
 * logs can share a sink without ambiguity.
 */
import pino, { type Logger } from 'pino';

export type { Logger };

export function createLogger(proc: string, level = process.env.LOG_LEVEL ?? 'info'): Logger {
  const pretty = process.env.LOG_PRETTY === '1';
  return pino({
    level,
    base: { proc },
    timestamp: pino.stdTimeFunctions.isoTime,
    // bigint is common in this codebase (wei amounts); pino would otherwise throw on it.
    formatters: { log: (obj) => JSON.parse(JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))) },
    redact: { paths: ['privateKey', '*.privateKey', 'secret', '*.secret', 'authorization', '*.authorization'], censor: '[redacted]' },
    ...(pretty ? { transport: { target: 'pino-pretty', options: { colorize: true } } } : {}),
  });
}

/** Silent logger for tests. */
export const nullLogger: Logger = pino({ level: 'silent' });
