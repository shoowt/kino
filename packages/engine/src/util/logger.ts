export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
type Level = LogLevel;

const LEVEL_ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function resolveMinLevel(): Level {
  const env = (process.env.KINO_LOG_LEVEL ?? 'info').toLowerCase();
  return env in LEVEL_ORDER ? (env as Level) : 'info';
}

const minLevel = LEVEL_ORDER[resolveMinLevel()];

/** Destino alternativo dos logs (ex.: arquivo), para não interferir numa interface de terminal. */
let sink: ((level: LogLevel, line: string) => void) | null = null;

export function setLogSink(next: ((level: LogLevel, line: string) => void) | null): void {
  sink = next;
}

function formatDetail(detail: unknown): string {
  if (detail instanceof Error) return detail.stack ?? detail.message;
  if (typeof detail === 'string') return detail;
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
}

export interface Logger {
  debug(message: string, ...details: unknown[]): void;
  info(message: string, ...details: unknown[]): void;
  warn(message: string, ...details: unknown[]): void;
  error(message: string, ...details: unknown[]): void;
  child(scope: string): Logger;
}

export function createLogger(scope: string): Logger {
  const write = (level: Level, message: string, details: unknown[]): void => {
    if (LEVEL_ORDER[level] < minLevel) return;
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${message}`;
    if (sink) {
      sink(level, details.length > 0 ? `${line} ${details.map(formatDetail).join(' ')}` : line);
      return;
    }
    const out = level === 'error' || level === 'warn' ? console.error : console.log;
    if (details.length > 0) out(line, ...details);
    else out(line);
  };
  return {
    debug: (m, ...d) => write('debug', m, d),
    info: (m, ...d) => write('info', m, d),
    warn: (m, ...d) => write('warn', m, d),
    error: (m, ...d) => write('error', m, d),
    child: (sub) => createLogger(`${scope}:${sub}`),
  };
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
