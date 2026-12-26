import type { PlayRequest, Stream, Subtitle } from '@kino/shared';
import { MAX_QUEUE, type QueueItem } from '../links/PlayQueue.js';

export const ROOM_PROTOCOL_VERSION = 1;

export class RoomError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RoomError';
  }
}

export type Readiness = 'idle' | 'loading' | 'buffering' | 'ready' | 'failed';

export interface RoomPerson {
  /** Identifica a pessoa dentro da sala; vazio se quem criou a sala usa uma versão antiga. */
  id: string;
  name: string;
  /** Foto ou cor de perfil; ver `cleanAvatar`. */
  avatar?: string | null;
  isHost: boolean;
  status: Readiness;
}

/** Transmissão de tela em andamento. */
export interface RoomShare {
  /** `id` de quem transmite. */
  by: string;
  title: string;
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
  /** `id` desta pessoa na sala. */
  selfId: string;
  share: RoomShare | null;
  /** `false` se quem criou a sala usa uma versão sem transmissão de tela. */
  canShare: boolean;
}

export interface RoomActivity {
  kind: 'join' | 'leave' | 'pause' | 'play' | 'seek' | 'next' | 'queue' | 'share';
  name: string;
  position: number | null;
  /** O que entrou na fila. */
  title?: string;
}

export type RoomEvents = {
  change: [RoomView];
  activity: [RoomActivity];
  /** Conteúdo que a sala passou a assistir; `null` quando o anfitrião para. */
  media: [PlayRequest | null];
  /** A sala acabou; a mensagem explica o motivo e é `null` se a saída partiu daqui. */
  closed: [string | null];
  /** A fila de links mudou. */
  queue: [];
  /** Um link enviado por este convidado não pôde entrar na fila. */
  linkFailed: [string];
  /** Mensagem da transmissão de tela, vinda de outra pessoa da sala. */
  signal: [{ from: string; data: string }];
};

export type GuestMessage =
  | { t: 'hello'; version: number; name: string; avatar?: string | null; proof: string }
  /** O perfil mudou com a sala aberta. */
  | { t: 'profile'; name: string; avatar: string | null }
  | { t: 'ping'; at: number }
  | { t: 'status'; media: number; status: Readiness }
  | { t: 'control'; id: number; paused?: boolean; seek?: number; next?: boolean }
  | { t: 'link'; url: string }
  | { t: 'unlink'; id: string }
  /** Começa a transmitir a tela; sem `title`, para. */
  | { t: 'share'; title: string | null }
  | { t: 'signal'; to: string; data: string };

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
  /** `links`: esta versão do anfitrião tem a fila de links. `id`: quem é este convidado; só vem de versões com transmissão de tela. */
  | { t: 'welcome'; links: boolean; id: string }
  | { t: 'share'; share: RoomShare | null }
  | { t: 'signal'; from: string; data: string }
  | { t: 'queue'; items: QueueItem[] }
  | { t: 'linkFailed'; reason: string }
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
const ACTIVITY: readonly string[] = ['join', 'leave', 'pause', 'play', 'seek', 'next', 'queue', 'share'];

function isRaw(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clean = value.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().slice(0, max);
  return clean || undefined;
}

export function cleanName(value: unknown): string {
  return cleanText(value, 24) ?? 'Alguém';
}

/** As mensagens que combinam a conexão da transmissão passam sem interpretação, só com limite de tamanho. */
const MAX_SIGNAL = 64_000;
const isSignal = (value: unknown): value is string => typeof value === 'string' && value.length <= MAX_SIGNAL;
const cleanId = (value: unknown): string => (typeof value === 'string' && /^[a-z\d]{1,12}$/.test(value) ? value : '');

/** Espaço para uma foto pequena: a lista de pessoas viaja inteira a cada mudança. */
export const MAX_AVATAR = 12_000;

/** Aceita só `cor:<matiz>` ou uma foto WebP ou JPEG embutida, que a janela usa direto no estilo. */
export function cleanAvatar(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_AVATAR) return null;
  return /^cor:\d{1,3}$/.test(value) || /^data:image\/(?:webp|jpeg);base64,[\w+/]+={0,2}$/.test(value) ? value : null;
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
    .filter((e): e is [string, string] => /^[\w-]{1,100}$/.test(e[0]) && typeof e[1] === 'string' && /^[^\x00-\x1f\x7f-\x9f]{0,4096}$/u.test(e[1]));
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
    name: cleanText(value.name, 200),
    title: cleanText(value.title, 500),
    sources: list(value.sources, 60).filter(
      (s): s is string => typeof s === 'string' && s.length <= 500 && /^(tracker:(udp|https?|wss?):\/\/|dht:)\S+$/i.test(s),
    ),
    subtitles: list(value.subtitles, 40).flatMap((s): Subtitle[] => {
      const subUrl = isRaw(s) ? webUrl(s.url) : undefined;
      if (!isRaw(s) || !subUrl) return [];
      return [{ id: cleanText(s.id, 200) ?? subUrl, url: subUrl, lang: cleanText(s.lang, 20) ?? 'und', label: cleanText(s.label, 100) }];
    }),
    behaviorHints: {
      bingeGroup: cleanText(hints.bingeGroup, 300),
      videoHash: cleanText(hints.videoHash, 100),
      videoSize: counter(hints.videoSize),
      filename: cleanText(hints.filename, 500),
      ...(proxy ? { proxyHeaders: { request: proxy } } : {}),
    },
  };
}

export function parsePlayRequest(value: unknown): PlayRequest | null {
  if (!isRaw(value)) return null;
  const stream = parseStream(value.stream);
  const type = cleanText(value.type, 50);
  const metaId = cleanText(value.metaId, 500);
  const videoId = cleanText(value.videoId, 500);
  if (!stream || !type || !metaId || !videoId) return null;
  return {
    stream,
    type,
    metaId,
    videoId,
    title: cleanText(value.title, 300),
    addonId: cleanText(value.addonId, 300),
    startTime: finite(value.startTime, 0, MAX_SECONDS),
  };
}

export function parseGuestMessage(raw: unknown): GuestMessage | null {
  if (!isRaw(raw)) return null;
  switch (raw.t) {
    case 'hello':
      if (typeof raw.version !== 'number' || typeof raw.proof !== 'string') return null;
      return { t: 'hello', version: raw.version, name: cleanName(raw.name), avatar: cleanAvatar(raw.avatar), proof: raw.proof };
    case 'profile':
      return { t: 'profile', name: cleanName(raw.name), avatar: cleanAvatar(raw.avatar) };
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
    case 'link': {
      const url = webUrl(raw.url);
      return url ? { t: 'link', url } : null;
    }
    case 'unlink':
      return typeof raw.id === 'string' ? { t: 'unlink', id: raw.id } : null;
    case 'share':
      return { t: 'share', title: raw.title === null ? null : (cleanText(raw.title, 120) ?? 'Tela') };
    case 'signal':
      return isSignal(raw.data) ? { t: 'signal', to: cleanId(raw.to), data: raw.data } : null;
    default:
      return null;
  }
}

function parseQueueItem(value: unknown): QueueItem[] {
  if (!isRaw(value) || typeof value.id !== 'string' || !/^[\w-]{1,40}$/.test(value.id)) return [];
  const url = webUrl(value.url);
  if (!url) return [];
  return [
    {
      id: value.id,
      url,
      title: cleanText(value.title, 200) ?? url,
      duration: finite(value.duration, 0, MAX_SECONDS) ?? null,
      by: cleanName(value.by),
    },
  ];
}

export function parseHostMessage(raw: unknown): HostMessage | null {
  if (!isRaw(raw)) return null;
  switch (raw.t) {
    case 'welcome':
      return { t: 'welcome', links: raw.links === true, id: cleanId(raw.id) };
    case 'share': {
      const by = isRaw(raw.share) ? cleanId(raw.share.by) : '';
      return { t: 'share', share: isRaw(raw.share) && by ? { by, title: cleanText(raw.share.title, 120) ?? 'Tela' } : null };
    }
    case 'signal':
      return isSignal(raw.data) ? { t: 'signal', from: cleanId(raw.from), data: raw.data } : null;
    case 'bye':
      return { t: 'bye' };
    case 'queue':
      return { t: 'queue', items: list(raw.items, MAX_QUEUE).flatMap(parseQueueItem) };
    case 'linkFailed':
      return { t: 'linkFailed', reason: cleanText(raw.reason, 200) ?? 'Não foi possível abrir esse link.' };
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
            id: cleanId(p.id),
            name: cleanName(p.name),
            avatar: cleanAvatar(p.avatar),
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
        activity: { kind: a.kind as RoomActivity['kind'], name: cleanName(a.name), position: finite(a.position, 0, MAX_SECONDS) ?? null, title: cleanText(a.title, 200) },
      };
    }
    default:
      return null;
  }
}
