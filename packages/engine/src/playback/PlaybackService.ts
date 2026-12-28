import {
  findNextVideo,
  getStreamSourceKind,
  type ExtraArgs,
  type MetaDetail,
  type MetaVideo,
  type NowPlaying,
  type PlaybackStatus,
  type PlayRequest,
  type Stream,
  type StreamsResult,
} from '@kino/shared';
import type { AddonAggregator } from '../addons/AddonAggregator.js';
import { needsExtractor, type LinkResolver } from '../links/LinkResolver.js';
import { LINK_TYPE, linkRequest, PlayQueue } from '../links/PlayQueue.js';
import { isYoutubeId } from '../links/youtube.js';
import { PlayerError } from '../mpv/MpvController.js';
import type { Player } from '../player/Player.js';
import type { StreamServer } from '../torrent/StreamServer.js';
import { TorrentError, trackersFromSources, type TorrentEngine } from '../torrent/TorrentEngine.js';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { createLogger, errorMessage } from '../util/logger.js';

const log = createLogger('playback');

/** Pausa entre o fim de um vídeo e o próximo da fila; dá tempo de quem está na sala terminar também. */
const QUEUE_DELAY_MS = 1_500;

/** Com outra fonte para tentar, não vale esperar muito por uma que não responde. */
const FALLBACK_TIMEOUT_MS = 18_000;
const MAX_ATTEMPTS = 8;

export class PlaybackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlaybackError';
  }
}

type PlaybackEvents = {
  status: [PlaybackStatus];
  /** Conteúdo pedido; `null` quando a reprodução para, falha ou o mpv é fechado. */
  request: [PlayRequest | null];
};

interface ResolvedSource {
  url: string;
  kind: NowPlaying['sourceKind'];
  live?: boolean;
  infoHash: string | null;
  headers: Record<string, string>;
  /** Dados do arquivo para busca de legendas por hash/nome. */
  subtitleExtra: ExtraArgs;
}

interface PlaybackContext {
  request: PlayRequest;
  meta: MetaDetail | null;
  /** Identifica a sessão de reprodução; pedidos antigos são descartados se outro começar. */
  token: number;
}

function formatEpisodeLabel(video: MetaVideo | undefined): string | null {
  if (!video) return null;
  const name = video.title ?? video.name ?? null;
  if (typeof video.season === 'number' && typeof video.episode === 'number') {
    const code = `S${String(video.season).padStart(2, '0')}E${String(video.episode).padStart(2, '0')}`;
    return name ? `${code} · ${name}` : code;
  }
  return name;
}

/** Canais dos addons e links de lista HLS. O próprio endereço confirma se é ao vivo. */
const mayBeLive = ({ type, stream }: PlayRequest): boolean =>
  type === LINK_TYPE ? /\.m3u8?(\?|$)/i.test(stream.url ?? '') : type !== 'movie' && type !== 'series' && type !== 'channel' && /^https?:/i.test(stream.url ?? '');

const sourceKey = ({ stream }: PlayRequest): string => stream.url ?? `${stream.infoHash}:${stream.fileIdx}`;

/**
 * Orquestra a reprodução: resolve o stream (HTTP direto, torrent ou YouTube),
 * prepara o torrent no servidor local, abre no player certo, carrega legendas dos addons
 * e implementa o "próximo episódio" respeitando o `bingeGroup`.
 */
export class PlaybackService extends TypedEmitter<PlaybackEvents> {
  private context: PlaybackContext | null = null;
  private nextToken = 1;
  /** Abre os próximos conteúdos pausados (usado pela sala para todos começarem juntos). */
  startPaused = false;
  /** Links que tocam depois do conteúdo atual. */
  readonly queue = new PlayQueue();
  /** Fontes que já falharam: ficam fora das próximas tentativas automáticas. */
  private readonly broken = new Set<string>();
  private advanceTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly addons: AddonAggregator,
    private readonly torrents: TorrentEngine,
    private readonly streamServer: StreamServer,
    private readonly player: Player,
    private readonly links: LinkResolver,
  ) {
    super();
    this.player.on('ended', () => this.scheduleNext());
    this.queue.on('added', () => {
      if (this.context && this.player.getState().status === 'ended') this.scheduleNext();
    });
    this.player.on('exited', () => {
      this.context = null;
      this.emit('request', null);
    });
  }

  get current(): PlayRequest | null {
    return this.context?.request ?? null;
  }

  /** O vídeo acabou: segue para a fila, se ninguém voltar o vídeo ou escolher outra coisa antes. */
  private scheduleNext(): void {
    if (this.advanceTimer || this.queue.items.length === 0) return;
    const token = this.context?.token;
    this.advanceTimer = setTimeout(() => {
      this.advanceTimer = null;
      if (token === undefined || !this.isCurrent(token) || this.player.getState().status !== 'ended') return;
      this.playNext().catch((err: unknown) => log.warn(`Próximo da fila: ${errorMessage(err)}`));
    }, QUEUE_DELAY_MS);
  }

  /** Abre um conteúdo. Se a fonte falhar, tenta as `alternatives`, em ordem, até uma abrir. */
  async play(request: PlayRequest, alternatives: PlayRequest[] = []): Promise<void> {
    const token = this.nextToken++;
    const attempts = [request, ...alternatives.filter((a) => !this.broken.has(sourceKey(a)))].slice(0, MAX_ATTEMPTS);
    for (const [index, attempt] of attempts.entries()) {
      const last = index === attempts.length - 1;
      try {
        await this.attempt(attempt, token, last ? null : FALLBACK_TIMEOUT_MS, index > 0 ? `Essa fonte não abriu. Tentando outra (${index + 1} de ${attempts.length}).` : null);
        return;
      } catch (err) {
        if (!this.isCurrent(token)) return;
        const message = errorMessage(err);
        this.broken.add(sourceKey(attempt));
        // Se o próprio player não abre, trocar de fonte não adianta.
        const playerFailed = err instanceof PlayerError && !this.player.isRunning;
        if (!last && !playerFailed) {
          log.warn(`Fonte com falha, tentando outra (${attempt.videoId}): ${message}`);
          continue;
        }
        const blocked = attempt.type === LINK_TYPE && !attempt.stream.ytId && err instanceof PlayerError ? ' O site pode ter bloqueado esta conexão.' : '';
        this.fail(attempt.videoId, `${message}${blocked}`);
        throw err instanceof PlaybackError ? err : new PlaybackError(`${message}${blocked}`);
      }
    }
  }

  private fail(videoId: string, message: string): void {
    log.error(`Falha ao reproduzir ${videoId}: ${message}`);
    // O erro é exibido pelo evento `playback.status`; sem mídia aberta, a barra do player some.
    if (!this.player.isRunning) this.player.setMedia(null);
    this.player.setPreparing(false, this.player.isRunning ? message : null);
    this.status('failed', videoId, message);
    this.emit('request', null);
  }

  private async attempt(request: PlayRequest, token: number, timeoutMs: number | null, note: string | null): Promise<void> {
    const context: PlaybackContext = { request, meta: null, token };
    this.context = context;
    const { videoId } = request;

    this.player.setPreparing(true);
    this.emit('request', request);
    this.status('resolving', videoId, note);

    const isLink = request.type === LINK_TYPE;
    const metaPromise = isLink ? null : this.addons.getMeta(request.type, request.metaId).catch(() => null);
    const source = await this.resolveSource(request.stream, videoId, token);
    const inBrowser = source.kind === 'youtube';
    if (isLink && !inBrowser && needsExtractor(source.url)) {
      if (!this.links.installed) this.status('installing-links', videoId, null);
      await this.links.ensure();
    }
    const meta = await metaPromise;
    if (!this.isCurrent(token)) return;
    context.meta = meta;

    if (source.kind === 'http' && mayBeLive(request)) {
      // Se a consulta falhar, o player ainda tenta sozinho.
      const found = await this.streamServer.live.open(source.url, source.headers).catch((err: unknown) => {
        log.warn(`Canal ao vivo: ${errorMessage(err)}`);
        return { url: source.url, live: !isLink };
      });
      if (!this.isCurrent(token)) return;
      if (found.url !== source.url) source.headers = {};
      source.url = found.url;
      source.live = found.live;
    }

    await this.player.select(inBrowser ? 'web' : 'mpv');
    if (!this.isCurrent(token)) return;
    this.player.setMedia(this.buildNowPlaying(request, meta, source));
    this.status(inBrowser ? 'opening-browser' : 'starting', videoId, this.player.browserUrl);

    await this.player.load(source.url, {
      title: this.buildTitle(request, meta),
      startTime: source.live ? undefined : request.startTime,
      headers: source.headers,
      paused: this.startPaused,
      timeoutMs: source.kind === 'torrent' ? 180_000 : inBrowser ? undefined : (timeoutMs ?? 60_000),
    });
    if (!this.isCurrent(token)) return;
    this.status('started', videoId, null);

    // As legendas não seguram o vídeo nem o derrubam se falharem.
    if (request.fetchSubtitles !== false && !isLink && !inBrowser && !source.live) {
      await this.loadSubtitles(request, source, token).catch((err: unknown) => log.warn(`Legendas: ${errorMessage(err)}`));
    }
  }

  /** Indica se há um link na fila ou um próximo episódio. */
  hasNext(): boolean {
    if (this.queue.items.length > 0) return true;
    const ctx = this.context;
    if (!ctx?.meta) return false;
    return findNextVideo(ctx.meta.videos, ctx.request.videoId) !== null;
  }

  /**
   * Reproduz o próximo link da fila ou, sem fila, o próximo episódio. Para o episódio, escolhe o stream com o mesmo `bingeGroup` do atual;
   * na falta, o primeiro do mesmo addon; por fim, o primeiro disponível.
   */
  async playNext(): Promise<boolean> {
    const item = this.queue.shift();
    if (item) {
      await this.play(linkRequest(item));
      return true;
    }
    const ctx = this.context;
    if (!ctx) return false;
    const meta = ctx.meta ?? (await this.addons.getMeta(ctx.request.type, ctx.request.metaId));
    const next = findNextVideo(meta?.videos, ctx.request.videoId);
    if (!meta || !next) return false;

    this.status('resolving', next.id, null);
    const streams = await this.addons.getStreams(ctx.request.type, next.id);
    const [picked, ...others] = this.rankNextStreams(streams, ctx.request);
    if (!picked) {
      const message = 'Nenhum stream encontrado para o próximo episódio.';
      this.status('failed', next.id, message);
      throw new PlaybackError(message);
    }

    const toRequest = ({ stream, addonId }: { stream: Stream; addonId: string }): PlayRequest => ({
      stream,
      type: ctx.request.type,
      metaId: ctx.request.metaId,
      videoId: next.id,
      title: meta.name,
      addonId,
      fetchSubtitles: ctx.request.fetchSubtitles,
    });
    await this.play(toRequest(picked), others.map(toRequest));
    return true;
  }

  async stop(): Promise<void> {
    this.context = null;
    this.emit('request', null);
    if (this.player.isRunning) await this.player.execute({ type: 'stop' });
    else this.player.setMedia(null);
  }

  /** Fontes do próximo episódio, da mais parecida com a atual para a menos. */
  private rankNextStreams(result: StreamsResult, previous: PlayRequest): Array<{ stream: Stream; addonId: string }> {
    const bingeGroup = previous.stream.behaviorHints?.bingeGroup;
    const rank = (p: { stream: Stream; addonId: string }): number =>
      bingeGroup && p.stream.behaviorHints?.bingeGroup === bingeGroup ? 0 : p.addonId === previous.addonId ? 1 : 2;
    return result.groups
      .flatMap((g) => g.streams.map((stream) => ({ stream, addonId: g.addonId })))
      .filter(({ stream }) => {
        const kind = getStreamSourceKind(stream);
        return kind !== null && kind !== 'external';
      })
      .sort((a, b) => rank(a) - rank(b));
  }

  private async resolveSource(stream: Stream, videoId: string, token: number): Promise<ResolvedSource> {
    const kind = getStreamSourceKind(stream);
    const headers = stream.behaviorHints?.proxyHeaders?.request ?? {};
    const hints = stream.behaviorHints ?? {};

    switch (kind) {
      case 'http':
        return {
          url: stream.url as string,
          kind: 'http',
          infoHash: null,
          headers,
          subtitleExtra: {
            videoHash: hints.videoHash,
            videoSize: hints.videoSize,
            filename: hints.filename,
          },
        };

      case 'youtube':
        if (!isYoutubeId(stream.ytId as string)) throw new PlaybackError('Vídeo do YouTube inválido.');
        return {
          url: `https://www.youtube.com/watch?v=${encodeURIComponent(stream.ytId as string)}`,
          kind: 'youtube',
          infoHash: null,
          headers: {},
          subtitleExtra: {},
        };

      case 'torrent': {
        const infoHash = (stream.infoHash as string).toLowerCase();
        this.status('connecting-peers', videoId, null);
        try {
          await this.torrents.ensure(infoHash, trackersFromSources(stream.sources));
        } catch (err) {
          throw err instanceof TorrentError ? new PlaybackError(err.message) : err;
        }
        if (!this.isCurrent(token)) throw new PlaybackError('Reprodução substituída.');
        const fileIdx = this.torrents.resolveFileIndex(infoHash, stream.fileIdx, hints.filename);
        const file = this.torrents.selectFile(infoHash, fileIdx);
        return {
          url: this.streamServer.streamUrl(infoHash, fileIdx, file.name),
          kind: 'torrent',
          infoHash,
          headers: {},
          subtitleExtra: {
            videoHash: hints.videoHash,
            videoSize: hints.videoSize ?? file.length,
            filename: hints.filename ?? file.name,
          },
        };
      }

      case 'external':
        throw new PlaybackError('Este stream abre um site externo e não pode ser reproduzido no player.');

      default:
        throw new PlaybackError('Stream sem origem reproduzível (url, infoHash ou ytId).');
    }
  }

  private async loadSubtitles(request: PlayRequest, source: ResolvedSource, token: number): Promise<void> {
    this.status('fetching-subtitles', request.videoId, null);
    const embedded = (request.stream.subtitles ?? []).map((s) => ({ ...s, addonId: 'stream' }));
    let fromAddons: typeof embedded = [];
    try {
      const result = await this.addons.getSubtitles(request.type, request.videoId, source.subtitleExtra);
      fromAddons = result.subtitles;
    } catch (err) {
      log.warn(`Falha ao buscar legendas: ${errorMessage(err)}`);
    }
    if (!this.isCurrent(token)) return;

    const seen = new Set<string>();
    for (const sub of [...embedded, ...fromAddons]) {
      if (seen.has(sub.url)) continue;
      seen.add(sub.url);
      try {
        await this.player.addSubtitle({ url: sub.url, lang: sub.lang, title: sub.label ?? sub.lang, select: false });
      } catch (err) {
        log.debug(`Legenda ignorada (${sub.url}): ${errorMessage(err)}`);
      }
    }
    if (seen.size > 0) await this.player.autoSelectSubtitle().catch(() => undefined);
    this.status('started', request.videoId, null);
  }

  private buildNowPlaying(request: PlayRequest, meta: MetaDetail | null, source: ResolvedSource): NowPlaying {
    const video = meta?.videos?.find((v) => v.id === request.videoId);
    return {
      type: request.type,
      metaId: request.metaId,
      videoId: request.videoId,
      title: meta?.name ?? request.title ?? request.stream.title ?? request.stream.name ?? request.videoId,
      subtitle: formatEpisodeLabel(video),
      poster: meta?.poster ?? null,
      background: meta?.background ?? null,
      addonId: request.addonId ?? null,
      sourceName: request.stream.name ?? null,
      sourceKind: source.kind,
      infoHash: source.infoHash,
      hasNextVideo: findNextVideo(meta?.videos, request.videoId) !== null,
      live: source.live === true,
    };
  }

  private buildTitle(request: PlayRequest, meta: MetaDetail | null): string {
    const video = meta?.videos?.find((v) => v.id === request.videoId);
    const base = meta?.name ?? request.title ?? request.stream.title ?? request.videoId;
    const episode = formatEpisodeLabel(video);
    return episode ? `${base} — ${episode}` : base;
  }

  private isCurrent(token: number): boolean {
    return this.context?.token === token;
  }

  private status(phase: PlaybackStatus['phase'], videoId: string, message: string | null): void {
    this.emit('status', { phase, videoId, message });
  }
}
