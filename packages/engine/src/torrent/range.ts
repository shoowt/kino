export interface ByteRange {
  start: number;
  /** Inclusivo. */
  end: number;
}

export type RangeParseResult =
  | { kind: 'none' }
  | { kind: 'range'; range: ByteRange }
  | { kind: 'unsatisfiable' };

/**
 * Interpreta o header `Range` (RFC 9110 §14.1.2) para um recurso de `size` bytes.
 * Suporta `bytes=a-b`, `bytes=a-` e `bytes=-n`. Para múltiplos intervalos, usa apenas o primeiro
 * (players de vídeo não usam multipart/byteranges).
 */
export function parseRangeHeader(header: string | undefined, size: number): RangeParseResult {
  if (header === undefined || header.trim() === '') return { kind: 'none' };
  const match = /^\s*bytes\s*=\s*(.+)$/i.exec(header);
  if (!match || !match[1]) return { kind: 'none' };

  const first = match[1].split(',')[0]?.trim() ?? '';
  const parts = /^(\d*)\s*-\s*(\d*)$/.exec(first);
  if (!parts) return { kind: 'none' };

  const [, rawStart = '', rawEnd = ''] = parts;
  if (rawStart === '' && rawEnd === '') return { kind: 'none' };
  if (size <= 0) return { kind: 'unsatisfiable' };

  if (rawStart === '') {
    const suffix = Number.parseInt(rawEnd, 10);
    if (suffix <= 0) return { kind: 'unsatisfiable' };
    return { kind: 'range', range: { start: Math.max(0, size - suffix), end: size - 1 } };
  }

  const start = Number.parseInt(rawStart, 10);
  if (start >= size) return { kind: 'unsatisfiable' };
  const end = rawEnd === '' ? size - 1 : Math.min(Number.parseInt(rawEnd, 10), size - 1);
  if (end < start) return { kind: 'unsatisfiable' };
  return { kind: 'range', range: { start, end } };
}
