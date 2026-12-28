/** Uma linha de uma lista HLS; as que apontam para outro arquivo levam o endereço completo dele. */
export interface Segment {
  seq: number;
  /** Linhas `#EXT…` que valem para este pedaço, sem o endereço da chave ou do cabeçalho. */
  tags: string[];
  url: string;
}

export interface MediaPlaylist {
  kind: 'media';
  version: number;
  targetDuration: number;
  segments: Segment[];
  /** A lista está completa: é um vídeo comum, não uma transmissão. */
  finished: boolean;
}

export interface MasterPlaylist {
  kind: 'master';
  /** As linhas da lista, com `{0}`, `{1}`… no lugar dos endereços. */
  lines: string[];
  urls: string[];
}

const URI = /URI="([^"]*)"/;
/** Valem para a lista toda ou não servem a uma transmissão repetida: não acompanham os pedaços. */
const LIST_TAGS = /^#EXT(M3U|-X-(VERSION|TARGETDURATION|MEDIA-SEQUENCE|DISCONTINUITY-SEQUENCE|PLAYLIST-TYPE|ALLOW-CACHE|INDEPENDENT-SEGMENTS|START|ENDLIST|SERVER-CONTROL|PART-INF|PART|PRELOAD-HINT|RENDITION-REPORT|SKIP))\b/;

const numberOf = (text: string, tag: string, fallback: number): number => {
  const value = Number(new RegExp(`^#EXT-X-${tag}:\\s*(\\d+)`, 'm').exec(text)?.[1]);
  return Number.isSafeInteger(value) ? value : fallback;
};

const absolute = (url: string, base: string): string => new URL(url, base).href;

export function parsePlaylist(text: string, base: string): MediaPlaylist | MasterPlaylist {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  if (lines.some((line) => line.startsWith('#EXT-X-STREAM-INF'))) {
    const urls: string[] = [];
    const place = (url: string): string => `{${urls.push(absolute(url, base)) - 1}}`;
    const kept = lines
      .filter((line) => !line.startsWith('#EXT-X-I-FRAME-STREAM-INF') && !line.startsWith('#EXT-X-SESSION-KEY'))
      .map((line) => (line.startsWith('#') ? line.replace(URI, (_, url: string) => `URI="${place(url)}"`) : place(line)));
    return { kind: 'master', lines: kept, urls };
  }

  const segments: Segment[] = [];
  let seq = numberOf(text, 'MEDIA-SEQUENCE', 0);
  let tags: string[] = [];
  // A chave e o cabeçalho valem para todos os pedaços seguintes, mesmo que o primeiro já tenha saído da lista.
  let sticky = new Map<string, string>();
  for (const line of lines) {
    if (line.startsWith('#')) {
      const name = /^#EXT-X-(KEY|MAP)\b/.exec(line)?.[1];
      if (name) sticky = new Map(sticky).set(name, line.replace(URI, (_, url: string) => `URI="${absolute(url, base)}"`));
      else if (line.startsWith('#EXT') && !LIST_TAGS.test(line)) tags.push(line);
      continue;
    }
    segments.push({ seq: seq++, tags: [...sticky.values(), ...tags], url: absolute(line, base) });
    tags = [];
  }
  return {
    kind: 'media',
    version: numberOf(text, 'VERSION', 3),
    targetDuration: numberOf(text, 'TARGETDURATION', 6),
    segments,
    finished: /^#EXT-X-(ENDLIST|PLAYLIST-TYPE:\s*VOD)/m.test(text),
  };
}
