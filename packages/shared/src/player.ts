import type { ContentType, Stream } from './stremio.js';

export type PlayerStatus = 'idle' | 'loading' | 'buffering' | 'playing' | 'paused' | 'ended' | 'error';

export type TrackKind = 'video' | 'audio' | 'sub';

/** Faixa reportada pelo MPV (`track-list`). */
export interface MediaTrack {
  id: number;
  kind: TrackKind;
  title: string | null;
  lang: string | null;
  codec: string | null;
  isDefault: boolean;
  isExternal: boolean;
  selected: boolean;
  /** Para áudio: número de canais. */
  channels: number | null;
}

export interface BufferingState {
  /** `true` quando o MPV pausou aguardando cache. */
  active: boolean;
  /** 0–100 enquanto está bufferizando; `null` se desconhecido. */
  percent: number | null;
  /** Segundos já em cache à frente da posição atual. */
  cacheAheadSeconds: number | null;
}

/** Contexto do que está tocando, usado pela UI desktop e mobile. */
export interface NowPlaying {
  type: ContentType;
  metaId: string;
  videoId: string;
  title: string;
  /** Ex.: "S02E05 · Nome do episódio". */
  subtitle: string | null;
  poster: string | null;
  background: string | null;
  addonId: string | null;
  sourceName: string | null;
  sourceKind: 'http' | 'torrent' | 'youtube';
  infoHash: string | null;
  hasNextVideo: boolean;
  /** Transmissão ao vivo: sem duração, sem volta e sem fim. */
  live: boolean;
}

export interface PlayerState {
  status: PlayerStatus;
  /** Valor bruto de `pause` no mpv (também é `true` durante o buffer se o usuário pausou). */
  paused: boolean;
  /** Segundos. */
  position: number;
  /** Segundos; `null` enquanto desconhecido (live ou carregando). */
  duration: number | null;
  /** 0–130 (escala do MPV). */
  volume: number;
  muted: boolean;
  speed: number;
  buffering: BufferingState;
  audioTracks: MediaTrack[];
  subtitleTracks: MediaTrack[];
  selectedAudioId: number | null;
  selectedSubtitleId: number | null;
  /** Atraso de legenda em segundos. */
  subtitleDelay: number;
  fullscreen: boolean;
  media: NowPlaying | null;
  error: string | null;
  /** Epoch ms do último update, para o cliente interpolar a barra de progresso. */
  updatedAt: number;
}

export const INITIAL_PLAYER_STATE: PlayerState = {
  status: 'idle',
  paused: false,
  position: 0,
  duration: null,
  volume: 100,
  muted: false,
  speed: 1,
  buffering: { active: false, percent: null, cacheAheadSeconds: null },
  audioTracks: [],
  subtitleTracks: [],
  selectedAudioId: null,
  selectedSubtitleId: null,
  subtitleDelay: 0,
  fullscreen: false,
  media: null,
  error: null,
  updatedAt: 0,
};

/** Comandos de controle do player (desktop UI e controle remoto). */
export type PlayerCommand =
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'togglePause' }
  | { type: 'stop' }
  | { type: 'seek'; position: number; mode?: 'absolute' | 'relative' | 'percent' }
  | { type: 'setVolume'; volume: number }
  | { type: 'changeVolume'; delta: number }
  | { type: 'setMuted'; muted: boolean }
  | { type: 'setSpeed'; speed: number }
  | { type: 'selectAudio'; trackId: number }
  | { type: 'selectSubtitle'; trackId: number | null }
  | { type: 'addSubtitle'; url: string; title?: string; lang?: string; select?: boolean }
  | { type: 'setSubtitleDelay'; seconds: number }
  | { type: 'setFullscreen'; fullscreen: boolean };

/** Pedido para iniciar a reprodução de um stream escolhido. */
export interface PlayRequest {
  stream: Stream;
  type: ContentType;
  metaId: string;
  /** Para filmes, igual a `metaId`; para séries, o id do episódio (ex.: `tt0903747:1:1`). */
  videoId: string;
  /** Título a exibir quando nenhum addon local conhece `metaId` (ex.: convidado de uma sala). */
  title?: string;
  /** Id do addon que forneceu o stream (para escolher o mesmo no próximo episódio). */
  addonId?: string;
  /** Posição inicial em segundos (retomar). */
  startTime?: number;
  /** Busca legendas nos addons e adiciona como faixas externas. Padrão: `true`. */
  fetchSubtitles?: boolean;
}

/** Estatísticas do motor de torrent para o stream ativo. */
export interface TorrentStats {
  infoHash: string;
  name: string | null;
  fileIdx: number | null;
  fileName: string | null;
  fileLength: number | null;
  /** bytes/s */
  downloadSpeed: number;
  uploadSpeed: number;
  downloaded: number;
  uploaded: number;
  peers: number;
  /** 0–1 do arquivo selecionado. */
  progress: number;
  ready: boolean;
}

export type PlaybackPhase = 'resolving' | 'connecting-peers' | 'installing-links' | 'opening-browser' | 'fetching-subtitles' | 'starting' | 'started' | 'failed';

export interface PlaybackStatus {
  phase: PlaybackPhase;
  videoId: string;
  /** Motivo em `failed`; endereço da aba em `opening-browser`. */
  message: string | null;
}
