import pc from 'picocolors';

export const isInteractive = process.stdin.isTTY === true && process.stdout.isTTY === true;

export function columns(): number {
  return Math.max(40, process.stdout.columns ?? 100);
}

/** Largura de exibição aproximada (emojis e CJK ocupam 2 colunas). */
export function displayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 0x200d || (code >= 0xfe00 && code <= 0xfe0f) || (code >= 0x300 && code <= 0x36f)) continue;
    width += code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6) || code >= 0x1f300) ? 2 : 1;
  }
  return width;
}

/** Corta o texto (sem cores) para caber em `width` colunas. */
export function fit(text: string, width: number): string {
  if (width <= 0) return '';
  if (displayWidth(text) <= width) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const w = displayWidth(ch);
    if (used + w > width - 1) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

export function pad(text: string, width: number): string {
  const fitted = fit(text, width);
  return fitted + ' '.repeat(Math.max(0, width - displayWidth(fitted)));
}

export function oneLine(text: string | undefined | null): string {
  return (text ?? '').replace(/\s*\n+\s*/g, ' · ').replace(/\s+/g, ' ').trim();
}

export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\n+/)) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      if (line && displayWidth(line) + 1 + displayWidth(word) > width) {
        lines.push(line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

export function formatTime(totalSeconds: number | null | undefined): string {
  if (totalSeconds === null || totalSeconds === undefined || !Number.isFinite(totalSeconds) || totalSeconds < 0) {
    return '--:--';
  }
  const s = Math.floor(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** exp;
  return `${value.toFixed(value >= 100 || exp === 0 ? 0 : 1)} ${units[exp]}`;
}

export interface Column<T> {
  header: string;
  width: number | 'flex';
  align?: 'left' | 'right';
  get: (row: T) => string;
}

/** Tabela de largura fixa; a coluna `flex` ocupa o espaço restante. */
export function renderTable<T>(rows: T[], cols: Column<T>[]): string[] {
  const gap = 2;
  const fixed = cols.reduce((n, c) => n + (c.width === 'flex' ? 0 : c.width), 0) + gap * (cols.length - 1);
  const flex = Math.max(12, columns() - fixed - 1);
  const widths = cols.map((c) => (c.width === 'flex' ? flex : c.width));
  const cell = (text: string, i: number): string => {
    const w = widths[i] ?? 10;
    const fitted = fit(text, w);
    const space = ' '.repeat(Math.max(0, w - displayWidth(fitted)));
    return cols[i]?.align === 'right' ? space + fitted : fitted + space;
  };
  const header = pc.dim(cols.map((c, i) => cell(c.header, i)).join(' '.repeat(gap)));
  return [header, ...rows.map((row) => cols.map((c, i) => cell(c.get(row), i)).join(' '.repeat(gap)).trimEnd())];
}

/** Spinner em stderr enquanto a promessa roda (só em terminal interativo). */
export async function withSpinner<T>(label: string, task: Promise<T>): Promise<T> {
  if (!process.stderr.isTTY) return task;
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  let i = 0;
  const draw = () => process.stderr.write(`\r${pc.cyan(frames[i++ % frames.length] ?? '')} ${pc.dim(label)}\x1b[K`);
  draw();
  const timer = setInterval(draw, 80);
  try {
    return await task;
  } finally {
    clearInterval(timer);
    process.stderr.write('\r\x1b[K');
  }
}

export function heading(text: string): string {
  return pc.bold(text);
}

export function errorLine(text: string): string {
  return `${pc.red('✖')} ${text}`;
}

export function successLine(text: string): string {
  return `${pc.green('✔')} ${text}`;
}
