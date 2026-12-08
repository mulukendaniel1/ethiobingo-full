// The only file in src allowed to call console.*. Everything is redacted first.
import { redactDeep, scrubString } from './redact.ts';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export function formatLogLine(
  level: LogLevel,
  message: string,
  fields: Record<string, unknown> = {},
  now: Date = new Date(),
): string {
  const safe = redactDeep(fields) as Record<string, unknown>;
  // Fixed keys come last so a caller cannot overwrite them.
  return JSON.stringify({ ...safe, at: now.toISOString(), level, msg: scrubString(message) });
}

export const log = {
  debug: (msg: string, fields?: Record<string, unknown>) => console.debug(formatLogLine('debug', msg, fields)),
  info: (msg: string, fields?: Record<string, unknown>) => console.log(formatLogLine('info', msg, fields)),
  warn: (msg: string, fields?: Record<string, unknown>) => console.warn(formatLogLine('warn', msg, fields)),
  error: (msg: string, fields?: Record<string, unknown>) => console.error(formatLogLine('error', msg, fields)),
};
