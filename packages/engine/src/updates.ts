import { cleanText } from './room/protocol.js';
import { createLogger, errorMessage } from './util/logger.js';
import { isNewer, VERSION } from './version.js';

const log = createLogger('updates');

const LATEST = 'https://api.github.com/repos/shoowt/kino/releases/latest';
const DOWNLOADS = 'https://github.com/shoowt/kino/releases/download/';
const TIMEOUT_MS = 10_000;
const MAX_NOTES = 12;

export interface Release {
  version: string;
  /** O que mudou, uma frase por item. */
  notes: string[];
  /** Instalador do Android. */
  apk: { url: string; size: number; sha256: string } | null;
}

interface RawRelease {
  tag_name?: unknown;
  body?: unknown;
  assets?: Array<{ name?: unknown; size?: unknown; digest?: unknown; browser_download_url?: unknown } | null>;
}

function parseRelease(raw: RawRelease, downloads: string): Release | null {
  const version = /^v(\d+\.\d+\.\d+)$/.exec(String(raw.tag_name))?.[1];
  if (!version) return null;
  const notes = String(raw.body ?? '')
    .split('\n')
    .flatMap((line) => cleanText(/^\s*[-*]\s+(.+)$/.exec(line)?.[1]?.replace(/\*\*|`/g, ''), 240) ?? [])
    .slice(0, MAX_NOTES);
  const file = (Array.isArray(raw.assets) ? raw.assets : []).find((asset) => /^[\w.-]+\.apk$/i.test(String(asset?.name)));
  const [url, sha256] = [String(file?.browser_download_url), /^sha256:([a-f\d]{64})$/.exec(String(file?.digest))?.[1]];
  const size = typeof file?.size === 'number' ? file.size : 0;
  return { version, notes, apk: url.startsWith(downloads) && sha256 && size > 0 ? { url, size, sha256 } : null };
}

/** Procura no GitHub uma versão mais nova que esta. Sem internet, responde `null`. */
export async function findUpdate(url: string | null = null): Promise<Release | null> {
  try {
    const response = await fetch(url ?? LATEST, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Kino' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return null;
    const release = parseRelease((await response.json()) as RawRelease, url ? new URL('/', url).href : DOWNLOADS);
    return release && isNewer(release.version, VERSION) ? release : null;
  } catch (err) {
    log.debug(`Sem resposta sobre versões novas: ${errorMessage(err)}`);
    return null;
  }
}
