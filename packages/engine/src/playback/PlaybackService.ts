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
import type { MpvController } from '../mpv/MpvController.js';
import type { StreamServer } from '../torrent/StreamServer.js';
import { TorrentError, trackersFromSources, type TorrentEngine } from '../torrent/TorrentEngine.js';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { createLogger, errorMessage } from '../util/logger.js';

const log = createLogger('playback');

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

/**
 * Orquestra a reprodução: resolve o stream (HTTP direto, torrent ou YouTube),
 * prepara o torrent no servidor local, abre no MPV, carrega legendas dos addons
 * e implementa o "próximo episódio" respeitando o `bingeGroup`.
 */
export class PlaybackService extends TypedEmitter<PlaybackEvents> {
  private context: PlaybackContext | null = null;
  private nextToken = 1;
  /** Abre os próximos conteúdos pausados (usado pela sala para todos começarem juntos). */
  startPaused = false;

  constructor(
    private readonly addons: AddonAggregator,
    private readonly torrents: TorrentEngine,
    private readonly streamServer: StreamServer,
    private readonly player: MpvController,
  ) {
    super();
    this.player.on('exited', () => {
      this.context = null;
      this.emit('request', null);
    });
  }

  get current(): PlayRequest | null {
    return this.context?.request ?? null;
  }

  async play(request: PlayRequest): Promise<void> {
    const token = this.nextToken++;
    const context: PlaybackContext = { request, meta: null, token };
    this.context = context;
    const { videoId } = request;

    try {
      this.status('resolving', videoId, null);
      this.player.setPreparing(true);
      this.emit('request', request);

      const metaPromise = this.addons.getMeta(request.type, request.metaId).catch(() => null);
      const source = await this.resolveSource(request.stream, videoId, token);
      const meta = await metaPromise;
      if (!this.isCurrent(token)) return;
      context.meta = meta;

      this.player.setMedia(this.buildNowPlaying(request, meta, source));
      this.status('starting', videoId, null);

      await this.player.load(source.url, {
        title: this.buildTitle(request, meta),
        startTime: request.startTime,
        headers: source.headers,
        paused: this.startPaused,
        timeoutMs: source.kind === 'torrent' ? 180_000 : 60_000,
      });
      if (!this.isCurrent(token)) return;
      this.status('started', videoId, null);

      if (request.fetchSubtitles !== false) await this.loadSubtitles(request, source, token);
    } catch (err) {
      if (!this.isCurrent(token)) return;
      const message = errorMessage(err);
      log.error(`Falha ao reproduzir ${videoId}: ${message}`);
      // O erro é exibido pelo evento `playback.status`; sem mídia aberta, a barra do player some.
      if (!this.player.isRunning) this.player.setMedia(null);
      this.player.setPreparing(false, this.player.isRunning ? message : null);
      this.status('failed', videoId, message);
      this.emit('request', null);
      throw err instanceof PlaybackError ? err : new PlaybackError(message);
    }
  }

  /** Indica se há próximo episódio para o conteúdo atual. */
  hasNext(): boolean {
    const ctx = this.context;
    if (!ctx?.meta) return false;
    return findNextVideo(ctx.meta.videos, ctx.request.videoId) !== null;
  }

  /**
   * Reproduz o próximo episódio. Escolhe o stream com o mesmo `bingeGroup` do atual;
   * na falta, o primeiro do mesmo addon; por fim, o primeiro disponível.
   */
  async playNext(): Promise<boolean> {
    const ctx = this.context;
    if (!ctx) return false;
    const meta = ctx.meta ?? (await this.addons.getMeta(ctx.request.type, ctx.request.metaId));
    const next = findNextVideo(meta?.videos, ctx.request.videoId);
    if (!meta || !next) return false;

    this.status('resolving', next.id, null);
    const streams = await this.addons.getStreams(ctx.request.type, next.id);
    const picked = this.pickNextStream(streams, ctx.request);
    if (!picked) {
      const message = 'Nenhum stream encontrado para o próximo episódio.';
      this.status('failed', next.id, message);
      throw new PlaybackError(message);
    }

    await this.play({
      stream: picked.stream,
      type: ctx.request.type,
      metaId: ctx.request.metaId,
      videoId: next.id,
      title: meta.name,
      addonId: picked.addonId,
      fetchSubtitles: ctx.request.fetchSubtitles,
    });
    return true;
  }

  async stop(): Promise<void> {
    this.context = null;
    this.emit('request', null);
    if (this.player.isRunning) await this.player.execute({ type: 'stop' });
    else this.player.setMedia(null);
  }

  private pickNextStream(result: StreamsResult, previous: PlayRequest): { stream: Stream; addonId: string } | null {
    const playable = result.groups.flatMap((g) =>
      g.streams
        .filter((s) => {
          const kind = getStreamSourceKind(s);
          return kind !== null && kind !== 'external';
        })
        .map((stream) => ({ stream, addonId: g.addonId })),
    );
    if (playable.length === 0) return null;

    const bingeGroup = previous.stream.behaviorHints?.bingeGroup;
    if (bingeGroup) {
      const same = playable.find((p) => p.stream.behaviorHints?.bingeGroup === bingeGroup);
      if (same) return same;
    }
    if (previous.addonId) {
      const sameAddon = playable.find((p) => p.addonId === previous.addonId);
      if (sameAddon) return sameAddon;
    }
    return playable[0] ?? null;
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
