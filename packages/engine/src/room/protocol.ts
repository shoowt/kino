import type { PlayRequest, Stream, Subtitle } from '@kino/shared';

export const ROOM_PROTOCOL_VERSION = 1;

export class RoomError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoomError';
  }
}

export type Readiness = 'idle' | 'loading' | 'buffering' | 'ready' | 'failed';

export interface RoomPerson {
  name: string;
  isHost: boolean;
  status: Readiness;
}

/** Retrato da sala para a interface. */
export interface RoomView {
  code: string;
  role: 'host' | 'guest';
  people: RoomPerson[];
  /** Nomes de quem ainda está carregando e segura a reprodução. */
  waitingFor: string[];
  /** Só para convidados: `false` enquanto tenta reconectar. */
  connected: boolean;
}

export interface RoomActivity {
  kind: 'join' | 'leave' | 'pause' | 'play' | 'seek' | 'next';
  name: string;
  position: number | null;
}

export type RoomEvents = {
  change: [RoomView];
  activity: [RoomActivity];
  /** Conteúdo que a sala passou a assistir; `null` quando o anfitrião para. */
  media: [PlayRequest | null];
  /** A sala acabou; a mensagem explica o motivo e é `null` se a saída partiu daqui. */
  closed: [string | null];
};

export type GuestMessage =
  | { t: 'hello'; version: number; name: string; proof: string }
  | { t: 'ping'; at: number }
  | { t: 'status'; media: number; status: Readiness }
  | { t: 'control'; id: number; paused?: boolean; seek?: number; next?: boolean };

export interface SyncMessage {
  t: 'sync';
  media: number;
  paused: boolean;
  position: number;
  speed: number;
  /** Último `control` deste convidado já aplicado pelo anfitrião. */
  ack: number;
}

export type HostMessage =
  | { t: 'welcome' }
  | { t: 'refused'; reason: 'version' | 'full' }
  | { t: 'pong'; at: number }
  | { t: 'people'; people: RoomPerson[]; waitingFor: string[] }
  | { t: 'media'; media: number; request: PlayRequest | null }
  | SyncMessage
  | { t: 'activity'; activity: RoomActivity }
  | { t: 'bye' };

/*
 * Tudo que chega pela rede é validado e reconstruído campo a campo: o conteúdo acaba
 * no mpv e no terminal, então só passam URLs http(s) e textos sem caracteres de controle.
 */

type Raw = Record<string, unknown>;

const READINESS: readonly string[] = ['idle', 'loading', 'buffering', 'ready', 'failed'];
const ACTIVITY: readonly string[] = ['join', 'leave', 'pause', 'play', 'seek', 'next'];

function isRaw(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\p{Cc}\p{Bidi_Control}]+/gu, ' ').trim().slice(0, max);
  return clean || undefined;
}

export function cleanName(value: unknown): string {
  return text(value, 24) ?? 'Alguém';
}

function finite(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

const MAX_SECONDS = 1_000_000;

function counter(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function list(value: unknown, max: number): unknown[] {
  return Array.isArray(value) ? value.slice(0, max) : [];
}

function webUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8_192) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function headers(value: unknown): Record<string, string> | undefined {
  if (!isRaw(value)) return undefined;
  const valid = Object.entries(value)
    .slice(0, 30)
    .filter((e): e is [string, string] => /^[\w-]{1,100}$/.test(e[0]) && typeof e[1] === 'string' && /^[^\p{Cc}]{0,4096}$/u.test(e[1]));
  return valid.length > 0 ? Object.fromEntries(valid) : undefined;
}

function parseStream(value: unknown): Stream | null {
  if (!isRaw(value)) return null;
  const hints = isRaw(value.behaviorHints) ? value.behaviorHints : {};
  const proxy = isRaw(hints.proxyHeaders) ? headers(hints.proxyHeaders.request) : undefined;
  const url = webUrl(value.url);
  const infoHash = typeof value.infoHash === 'string' && /^([a-f\d]{40}|[a-z2-7]{32})$/i.test(value.infoHash) ? value.infoHash : undefined;
  const ytId = typeof value.ytId === 'string' && /^[\w-]{5,20}$/.test(value.ytId) ? value.ytId : undefined;
  if (!url && !infoHash && !ytId) return null;
  return {
    url,
    infoHash,
    ytId,
    fileIdx: counter(value.fileIdx),
    name: text(value.name, 200),
    title: text(value.title, 500),
    sources: list(value.sources, 60).filter(
      (s): s is string => typeof s === 'string' && s.length <= 500 && /^(tracker:(udp|https?|wss?):\/\/|dht:)\S+$/i.test(s),
    ),
    subtitles: list(value.subtitles, 40).flatMap((s): Subtitle[] => {
      const subUrl = isRaw(s) ? webUrl(s.url) : undefined;
      if (!isRaw(s) || !subUrl) return [];
      return [{ id: text(s.id, 200) ?? subUrl, url: subUrl, lang: text(s.lang, 20) ?? 'und', label: text(s.label, 100) }];
    }),
    behaviorHints: {
      bingeGroup: text(hints.bingeGroup, 300),
      videoHash: text(hints.videoHash, 100),
      videoSize: counter(hints.videoSize),
      filename: text(hints.filename, 500),
      ...(proxy ? { proxyHeaders: { request: proxy } } : {}),
    },
  };
}

export function parsePlayRequest(value: unknown): PlayRequest | null {
  if (!isRaw(value)) return null;
  const stream = parseStream(value.stream);
  const type = text(value.type, 50);
  const metaId = text(value.metaId, 500);
  const videoId = text(value.videoId, 500);
  if (!stream || !type || !metaId || !videoId) return null;
  return {
    stream,
    type,
    metaId,
    videoId,
    title: text(value.title, 300),
    addonId: text(value.addonId, 300),
    startTime: finite(value.startTime, 0, MAX_SECONDS),
  };
}

export function parseGuestMessage(raw: unknown): GuestMessage | null {
  if (!isRaw(raw)) return null;
  switch (raw.t) {
    case 'hello':
      if (typeof raw.version !== 'number' || typeof raw.proof !== 'string') return null;
      return { t: 'hello', version: raw.version, name: cleanName(raw.name), proof: raw.proof };
    case 'ping': {
      const at = finite(raw.at, 0, Number.MAX_SAFE_INTEGER);
      return at === undefined ? null : { t: 'ping', at };
    }
    case 'status': {
      const media = counter(raw.media);
      if (media === undefined || !READINESS.includes(raw.status as string)) return null;
      return { t: 'status', media, status: raw.status as Readiness };
    }
    case 'control': {
      const id = counter(raw.id);
      if (id === undefined) return null;
      return {
        t: 'control',
        id,
        paused: typeof raw.paused === 'boolean' ? raw.paused : undefined,
        seek: finite(raw.seek, 0, MAX_SECONDS),
        next: raw.next === true,
      };
    }
    default:
      return null;
  }
}

export function parseHostMessage(raw: unknown): HostMessage | null {
  if (!isRaw(raw)) return null;
  switch (raw.t) {
    case 'welcome':
    case 'bye':
      return { t: raw.t };
    case 'refused':
      return { t: 'refused', reason: raw.reason === 'full' ? 'full' : 'version' };
    case 'pong': {
      const at = finite(raw.at, 0, Number.MAX_SAFE_INTEGER);
      return at === undefined ? null : { t: 'pong', at };
    }
    case 'people':
      return {
        t: 'people',
        people: list(raw.people, 50)
          .filter(isRaw)
          .map((p) => ({
            name: cleanName(p.name),
            isHost: p.isHost === true,
            status: READINESS.includes(p.status as string) ? (p.status as Readiness) : 'idle',
          })),
        waitingFor: list(raw.waitingFor, 50).map(cleanName),
      };
    case 'media': {
      const media = counter(raw.media);
      return media === undefined ? null : { t: 'media', media, request: parsePlayRequest(raw.request) };
    }
    case 'sync': {
      const media = counter(raw.media);
      const position = finite(raw.position, 0, MAX_SECONDS);
      const speed = finite(raw.speed, 0.25, 4);
      const ack = counter(raw.ack);
      if (media === undefined || position === undefined || speed === undefined || ack === undefined) return null;
      return { t: 'sync', media, paused: raw.paused === true, position, speed, ack };
    }
    case 'activity': {
      const a = raw.activity;
      if (!isRaw(a) || !ACTIVITY.includes(a.kind as string)) return null;
      return {
        t: 'activity',
        activity: { kind: a.kind as RoomActivity['kind'], name: cleanName(a.name), position: finite(a.position, 0, MAX_SECONDS) ?? null },
      };
    }
    default:
      return null;
  }
}
