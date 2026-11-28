import fs from 'node:fs/promises';
import { AddonAggregator } from './addons/AddonAggregator.js';
import { AddonClient } from './addons/AddonClient.js';
import { AddonStore } from './addons/AddonStore.js';
import { loadConfig, type EngineConfig } from './config.js';
import { MpvController } from './mpv/MpvController.js';
import { PlaybackService } from './playback/PlaybackService.js';
import { StreamServer } from './torrent/StreamServer.js';
import { TorrentEngine } from './torrent/TorrentEngine.js';
import { createLogger } from './util/logger.js';

const log = createLogger('engine');

/**
 * Composição dos serviços locais do KINO.
 * É a fachada consumida pela CLI.
 */
export class KinoEngine {
  readonly config: EngineConfig;
  readonly addons: AddonAggregator;
  readonly torrents: TorrentEngine;
  readonly streamServer: StreamServer;
  readonly player: MpvController;
  readonly playback: PlaybackService;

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
    this.player = new MpvController({
      mpvPath: this.config.mpvPath,
      extraArgs: this.config.mpvExtraArgs,
      fullscreen: this.config.mpvFullscreen,
      preferredSubtitleLangs: this.config.preferredSubtitleLangs,
      telemetryIntervalMs: this.config.telemetryIntervalMs,
    });
    this.playback = new PlaybackService(this.addons, this.torrents, this.streamServer, this.player);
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

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;
    await this.player.shutdown();
    await this.streamServer.stop();
    await this.torrents.destroyAll();
    log.info('KINO engine encerrado.');
  }
}

export { loadConfig, type EngineConfig } from './config.js';
export { AddonAggregator, AddonNotFoundError, ProtectedAddonError } from './addons/AddonAggregator.js';
export { AddonClient, AddonRequestError } from './addons/AddonClient.js';
export { MpvController, PlayerError } from './mpv/MpvController.js';
export { MpvIpc, MpvCommandError, MpvConnectionError } from './mpv/MpvIpc.js';
export { PlaybackService, PlaybackError } from './playback/PlaybackService.js';
export { StreamServer } from './torrent/StreamServer.js';
export { TorrentEngine, TorrentError } from './torrent/TorrentEngine.js';
export { parseRangeHeader } from './torrent/range.js';
export { setLogSink, type LogLevel } from './util/logger.js';
export { locateMpv } from './mpv/locateMpv.js';
