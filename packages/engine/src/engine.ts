import fs from 'node:fs/promises';
import path from 'node:path';
import { AddonAggregator } from './addons/AddonAggregator.js';
import { AddonClient } from './addons/AddonClient.js';
import { AddonStore } from './addons/AddonStore.js';
import { loadConfig, type EngineConfig } from './config.js';
import { FriendService } from './friends/FriendService.js';
import { isLocalLink, LinkError, LinkResolver, parseLink } from './links/LinkResolver.js';
import { MAX_QUEUE, type QueueItem } from './links/PlayQueue.js';
import { CompatMode } from './mpv/compat.js';
import { MpvController } from './mpv/MpvController.js';
import { Player } from './player/Player.js';
import { PlaybackService } from './playback/PlaybackService.js';
import { RoomGuest } from './room/RoomGuest.js';
import { RoomHost } from './room/RoomHost.js';
import { StreamServer } from './torrent/StreamServer.js';
import { TorrentEngine } from './torrent/TorrentEngine.js';
import { createLogger } from './util/logger.js';
import { ShareTab } from './web/ShareTab.js';
import { WebPlayer } from './web/WebPlayer.js';

const log = createLogger('engine');

/**
 * Composição dos serviços locais do KINO.
 * É a fachada consumida pelo aplicativo e pela CLI.
 */
export class KinoEngine {
  readonly config: EngineConfig;
  readonly addons: AddonAggregator;
  readonly torrents: TorrentEngine;
  readonly streamServer: StreamServer;
  readonly player: Player;
  readonly playback: PlaybackService;
  readonly friends: FriendService;
  readonly links: LinkResolver;

  /** Sala aberta neste processo, como anfitrião ou convidado. */
  room: RoomHost | RoomGuest | null = null;

  /** Aba que mostra a tela transmitida na sala; `null` no aplicativo, que a mostra na própria janela. */
  shareTab: ShareTab | null = null;

  private started = false;

  constructor(overrides: Partial<EngineConfig> = {}) {
    this.config = loadConfig(overrides);
    const client = new AddonClient({ timeoutMs: this.config.addonTimeoutMs, userAgent: `Kino/${this.config.appVersion}` });
    this.addons = new AddonAggregator(new AddonStore(this.config.dataDir), client);
    this.torrents = new TorrentEngine({
      cacheDir: this.config.torrentCacheDir,
      maxConnections: this.config.torrentMaxConnections,
      metadataTimeoutMs: this.config.torrentMetadataTimeoutMs,
      idleTimeoutMs: this.config.torrentIdleTimeoutMs,
    });
    this.streamServer = new StreamServer(this.torrents, { host: this.config.streamHost, port: this.config.streamPort });
    this.links = new LinkResolver(this.config.dataDir, this.config.nodePath, this.config.extractor);
    const mpv = new MpvController({
      mpvPath: this.config.mpvPath,
      extraArgs: this.config.mpvExtraArgs,
      fullscreen: this.config.mpvFullscreen,
      window: this.config.mpvWindow,
      launcher: this.config.mpvLauncher,
      preferredSubtitleLangs: this.config.preferredSubtitleLangs,
      telemetryIntervalMs: this.config.telemetryIntervalMs,
      compat: new CompatMode(path.join(this.config.dataDir, 'mpv-compat.json'), this.config.mpvCompat),
      extractor: this.links,
    });
    this.player = new Player(mpv, new WebPlayer({ browser: this.config.browser, openPage: this.config.openPage }));
    this.playback = new PlaybackService(this.addons, this.torrents, this.streamServer, this.player, this.links);
    this.friends = new FriendService({ dataDir: this.config.dataDir, bootstrap: this.config.roomBootstrap });
  }

  async start(): Promise<void> {
    if (this.started) return;
    await fs.mkdir(this.config.dataDir, { recursive: true });
    await fs.mkdir(this.config.torrentCacheDir, { recursive: true });
    await this.streamServer.start();
    await this.addons.init();
    this.started = true;
    log.info(`KINO engine ${this.config.appVersion} pronto. Dados em ${this.config.dataDir}`);
  }

  /** Abre uma sala; quem tiver o código assiste junto. */
  async createRoom(name: string): Promise<RoomHost> {
    await this.leaveRoom();
    const room = await RoomHost.create({
      player: this.player,
      playback: this.playback,
      links: this.links,
      name,
      avatar: this.friends.avatar,
      bootstrap: this.config.roomBootstrap,
    });
    this.trackRoom(room);
    return room;
  }

  /** Entra na sala de outra pessoa. */
  async joinRoom(code: string, name: string): Promise<RoomGuest> {
    await this.leaveRoom();
    const room = await RoomGuest.join({ player: this.player, playback: this.playback, code, name, avatar: this.friends.avatar, bootstrap: this.config.roomBootstrap });
    this.trackRoom(room);
    return room;
  }

  /** Salva o nome e a foto, e avisa os amigos e a sala. */
  async setProfile(name: string, avatar: string | null): Promise<void> {
    await this.friends.setProfile(name, avatar);
    this.room?.setProfile(this.friends.name ?? name, this.friends.avatar);
  }

  /** Links à espera, da sala ou só deste usuário. */
  get queue(): readonly QueueItem[] {
    return this.room?.role === 'guest' ? this.room.queue : this.playback.queue.items;
  }

  /**
   * Põe um link na fila e retorna o que entrou. Para convidados, quem responde é o anfitrião,
   * pelos eventos da sala, e o retorno é vazio.
   */
  async addLink(input: string): Promise<QueueItem[]> {
    const url = parseLink(input);
    const { room } = this;
    if (room && isLocalLink(url)) throw new LinkError('Esse endereço só abre na sua rede, não para quem está na sala.');
    if (room?.role === 'guest') {
      room.addLink(url.href);
      return [];
    }
    const added = this.playback.queue.add(await this.links.resolve(url), room?.hostName ?? this.friends.name ?? 'Você');
    if (added.length === 0) throw new LinkError(`A fila está cheia (${MAX_QUEUE} vídeos).`);
    return added;
  }

  removeLink(id: string): void {
    if (this.room?.role === 'guest') this.room.removeLink(id);
    else this.playback.queue.remove(id);
  }

  async leaveRoom(): Promise<void> {
    const room = this.room;
    this.room = null;
    await room?.close();
  }

  private trackRoom(room: RoomHost | RoomGuest): void {
    this.room = room;
    const tab = this.config.openPage ? null : new ShareTab({ room, browser: this.config.browser });
    this.shareTab = tab;
    room.on('closed', () => {
      if (this.room === room) this.room = null;
      if (this.shareTab === tab) this.shareTab = null;
      this.friends.cancelInvites();
    });
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    await this.leaveRoom();
    await Promise.all([this.friends.stop(), this.player.shutdown()]);
    await this.streamServer.stop();
    await this.torrents.destroyAll();
    log.info('KINO engine encerrado.');
  }
}

export { loadConfig, type EngineConfig } from './config.js';
export { AddonAggregator, AddonNotFoundError, ProtectedAddonError } from './addons/AddonAggregator.js';
export { AddonClient, AddonRequestError } from './addons/AddonClient.js';
export { FriendError, FriendService, type Friend, type FriendInvite } from './friends/FriendService.js';
export { formatFriendCode, parseFriendCode } from './friends/code.js';
export { LinkError, LinkResolver } from './links/LinkResolver.js';
export { LINK_TYPE, linkRequest, type QueueItem } from './links/PlayQueue.js';
export { MpvController, PlayerError } from './mpv/MpvController.js';
export { MpvIpc, MpvCommandError, MpvConnectionError } from './mpv/MpvIpc.js';
export { Player } from './player/Player.js';
export { PlaybackService, PlaybackError } from './playback/PlaybackService.js';
export { formatRoomCode, normalizeRoomCode } from './room/code.js';
export { RoomError, type RoomActivity, type RoomEvents, type RoomPerson, type RoomShare, type RoomView } from './room/protocol.js';
export { RoomGuest } from './room/RoomGuest.js';
export { RoomHost } from './room/RoomHost.js';
export { StreamServer } from './torrent/StreamServer.js';
export { TorrentEngine, TorrentError } from './torrent/TorrentEngine.js';
export { parseRangeHeader } from './torrent/range.js';
export { setLogSink, type LogLevel } from './util/logger.js';
export { findUpdate, type Release } from './updates.js';
export { VERSION } from './version.js';
export type { MpvProcess } from './mpv/MpvController.js';
export { locateMpv } from './mpv/locateMpv.js';
