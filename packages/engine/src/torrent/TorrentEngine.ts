import fs from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import torrentStream from 'torrent-stream';
import type { TorrentStats } from '@kino/shared';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { createLogger, errorMessage } from '../util/logger.js';
import type { ByteRange } from './range.js';

const log = createLogger('torrent');

/** Trackers públicos usados quando o addon não informa `sources`. */
const DEFAULT_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.openbittorrent.com:6969/announce',
  'udp://explodie.org:6969/announce',
  'udp://tracker.dler.org:6969/announce',
];

const VIDEO_EXTENSIONS = new Set([
  '.mkv', '.mp4', '.m4v', '.avi', '.mov', '.wmv', '.webm', '.ts', '.m2ts', '.mpg', '.mpeg', '.flv', '.ogv', '.3gp',
]);

export class TorrentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TorrentError';
  }
}

export interface TorrentEngineOptions {
  cacheDir: string;
  maxConnections: number;
  metadataTimeoutMs: number;
  idleTimeoutMs: number;
}

export interface TorrentFileInfo {
  index: number;
  name: string;
  path: string;
  length: number;
}

interface ManagedTorrent {
  infoHash: string;
  engine: torrentStream.Engine;
  ready: Promise<void>;
  isReady: boolean;
  activeStreams: number;
  lastActivity: number;
  selectedFileIdx: number | null;
  cachePath: string;
}

type TorrentEngineEvents = {
  stats: [TorrentStats];
};

export function isValidInfoHash(value: string): boolean {
  return /^[a-f0-9]{40}$/i.test(value);
}

/** Separa `sources` do Stremio (`tracker:<url>` / `dht:<hash>`) em lista de trackers. */
export function trackersFromSources(sources: string[] | undefined): string[] {
  if (!sources) return [];
  return sources
    .filter((s) => s.startsWith('tracker:'))
    .map((s) => s.slice('tracker:'.length))
    .filter((s) => /^(udp|https?|wss?):\/\//i.test(s));
}

/**
 * Gerencia torrents ativos com `torrent-stream`.
 * As leituras são feitas por `createReadStream({ start, end })`, que prioriza
 * as peças do intervalo pedido — garantindo download sequencial a partir de qualquer posição (seek).
 */
export class TorrentEngine extends TypedEmitter<TorrentEngineEvents> {
  private readonly torrents = new Map<string, ManagedTorrent>();
  private readonly sweepTimer: NodeJS.Timeout;
  private readonly statsTimer: NodeJS.Timeout;

  constructor(private readonly options: TorrentEngineOptions) {
    super();
    this.sweepTimer = setInterval(() => this.sweepIdle(), 30_000);
    this.sweepTimer.unref();
    this.statsTimer = setInterval(() => this.emitStats(), 1_000);
    this.statsTimer.unref();
  }

  /** Inicia (ou reaproveita) o torrent e aguarda os metadados. */
  async ensure(infoHashInput: string, extraTrackers: string[] = []): Promise<void> {
    const infoHash = infoHashInput.toLowerCase();
    if (!isValidInfoHash(infoHash)) throw new TorrentError(`infoHash inválido: ${infoHashInput}`);

    let managed = this.torrents.get(infoHash);
    if (!managed) managed = this.start(infoHash, extraTrackers);
    managed.lastActivity = Date.now();
    await managed.ready;
  }

  /**
   * Resolve qual arquivo reproduzir: usa `fileIdx` se válido; caso contrário,
   * procura pelo `filename` sugerido e, por fim, o maior arquivo de vídeo.
   */
  resolveFileIndex(infoHash: string, fileIdx?: number | null, filenameHint?: string): number {
    const managed = this.requireReady(infoHash);
    const files = managed.engine.files;
    if (typeof fileIdx === 'number' && fileIdx >= 0 && fileIdx < files.length) return fileIdx;

    if (filenameHint) {
      const hint = filenameHint.toLowerCase();
      const byName = files.findIndex((f) => f.name.toLowerCase() === hint);
      if (byName >= 0) return byName;
    }

    let best = -1;
    let bestSize = -1;
    files.forEach((file, index) => {
      if (VIDEO_EXTENSIONS.has(path.extname(file.name).toLowerCase()) && file.length > bestSize) {
        best = index;
        bestSize = file.length;
      }
    });
    if (best < 0) throw new TorrentError('Nenhum arquivo de vídeo encontrado no torrent.');
    return best;
  }

  /** Marca o arquivo como selecionado: o download contínuo passa a focar nele. */
  selectFile(infoHash: string, fileIdx: number): TorrentFileInfo {
    const managed = this.requireReady(infoHash);
    const file = managed.engine.files[fileIdx];
    if (!file) throw new TorrentError(`Arquivo ${fileIdx} não existe no torrent.`);
    if (managed.selectedFileIdx !== fileIdx) {
      if (managed.selectedFileIdx !== null) managed.engine.files[managed.selectedFileIdx]?.deselect();
      file.select();
      managed.selectedFileIdx = fileIdx;
    }
    return { index: fileIdx, name: file.name, path: file.path, length: file.length };
  }

  getFile(infoHash: string, fileIdx: number): TorrentFileInfo {
    const managed = this.requireReady(infoHash);
    const file = managed.engine.files[fileIdx];
    if (!file) throw new TorrentError(`Arquivo ${fileIdx} não existe no torrent.`);
    return { index: fileIdx, name: file.name, path: file.path, length: file.length };
  }

  listFiles(infoHash: string): TorrentFileInfo[] {
    const managed = this.requireReady(infoHash);
    return managed.engine.files.map((f, index) => ({ index, name: f.name, path: f.path, length: f.length }));
  }

  /** Stream de leitura do intervalo pedido; contabiliza streams ativos para a limpeza por ociosidade. */
  createReadStream(infoHash: string, fileIdx: number, range?: ByteRange): Readable {
    const managed = this.requireReady(infoHash);
    const file = managed.engine.files[fileIdx];
    if (!file) throw new TorrentError(`Arquivo ${fileIdx} não existe no torrent.`);

    const stream = file.createReadStream(range ? { start: range.start, end: range.end } : undefined);
    managed.activeStreams += 1;
    managed.lastActivity = Date.now();
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      managed.activeStreams = Math.max(0, managed.activeStreams - 1);
      managed.lastActivity = Date.now();
    };
    stream.once('close', release);
    stream.once('end', release);
    stream.once('error', release);
    return stream;
  }

  getStats(infoHashInput: string): TorrentStats | null {
    const managed = this.torrents.get(infoHashInput.toLowerCase());
    if (!managed) return null;
    const { engine } = managed;
    const file = managed.selectedFileIdx !== null ? engine.files[managed.selectedFileIdx] : undefined;
    return {
      infoHash: managed.infoHash,
      name: engine.torrent?.name ?? null,
      fileIdx: managed.selectedFileIdx,
      fileName: file?.name ?? null,
      fileLength: file?.length ?? null,
      downloadSpeed: engine.swarm.downloadSpeed(),
      uploadSpeed: engine.swarm.uploadSpeed(),
      downloaded: engine.swarm.downloaded,
      uploaded: engine.swarm.uploaded,
      peers: engine.swarm.wires.length,
      progress: file ? this.fileProgress(managed, file) : 0,
      ready: managed.isReady,
    };
  }

  /** Mantém o torrent vivo enquanto o player o usa (mesmo entre requisições HTTP). */
  touch(infoHash: string): void {
    const managed = this.torrents.get(infoHash.toLowerCase());
    if (managed) managed.lastActivity = Date.now();
  }

  async destroy(infoHashInput: string): Promise<void> {
    const infoHash = infoHashInput.toLowerCase();
    const managed = this.torrents.get(infoHash);
    if (!managed) return;
    this.torrents.delete(infoHash);
    // Fecha o swarm e os descritores de arquivo antes de apagar o cache (obrigatório no Windows).
    await new Promise<void>((resolve) => managed.engine.destroy(() => resolve()));
    await fs.rm(managed.cachePath, { recursive: true, force: true }).catch(() => undefined);
    await fs
      .rm(path.join(this.options.cacheDir, 'torrent-stream', `${infoHash}.torrent`), { force: true })
      .catch(() => undefined);
    log.info(`Torrent ${infoHash} destruído e cache removido.`);
  }

  async destroyAll(): Promise<void> {
    clearInterval(this.sweepTimer);
    clearInterval(this.statsTimer);
    await Promise.all([...this.torrents.keys()].map((hash) => this.destroy(hash)));
  }

  private start(infoHash: string, extraTrackers: string[]): ManagedTorrent {
    const trackers = [...new Set([...extraTrackers, ...DEFAULT_TRACKERS])];
    const magnet = `magnet:?xt=urn:btih:${infoHash}${trackers.map((t) => `&tr=${encodeURIComponent(t)}`).join('')}`;
    const cachePath = path.join(this.options.cacheDir, infoHash);

    const engine = torrentStream(magnet, {
      connections: this.options.maxConnections,
      uploads: 4,
      path: cachePath,
      tmp: this.options.cacheDir,
      verify: true,
      dht: true,
      tracker: true,
      trackers,
    });

    const managed: ManagedTorrent = {
      infoHash,
      engine,
      isReady: false,
      activeStreams: 0,
      lastActivity: Date.now(),
      selectedFileIdx: null,
      cachePath,
      ready: Promise.resolve(),
    };

    managed.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new TorrentError('Tempo esgotado ao obter metadados do torrent (sem peers?).'));
        void this.destroy(infoHash);
      }, this.options.metadataTimeoutMs);

      const onReady = (): void => {
        cleanup();
        managed.isReady = true;
        for (const file of engine.files) file.deselect();
        log.info(`Torrent pronto: ${engine.torrent?.name ?? infoHash} (${engine.files.length} arquivos).`);
        resolve();
      };
      const onError = (err: Error): void => {
        cleanup();
        reject(new TorrentError(`Erro no torrent: ${err.message}`));
        void this.destroy(infoHash);
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        engine.off('ready', onReady);
        engine.off('error', onError);
      };
      engine.once('ready', onReady);
      engine.once('error', onError);
    });
    managed.ready.catch((err: unknown) => log.warn(`Torrent ${infoHash}: ${errorMessage(err)}`));

    engine.on('error', (err: Error) => log.warn(`Torrent ${infoHash}: ${err.message}`));
    this.torrents.set(infoHash, managed);
    log.info(`Iniciando torrent ${infoHash} com ${trackers.length} trackers.`);
    return managed;
  }

  private requireReady(infoHashInput: string): ManagedTorrent {
    const managed = this.torrents.get(infoHashInput.toLowerCase());
    if (!managed) throw new TorrentError(`Torrent não iniciado: ${infoHashInput}`);
    if (!managed.isReady) throw new TorrentError('Metadados do torrent ainda não disponíveis.');
    return managed;
  }

  private fileProgress(managed: ManagedTorrent, file: torrentStream.TorrentFile): number {
    const { engine } = managed;
    const info = engine.torrent;
    if (!info || !engine.bitfield || file.length === 0) return 0;
    const first = Math.floor(file.offset / info.pieceLength);
    const last = Math.floor((file.offset + file.length - 1) / info.pieceLength);
    let have = 0;
    for (let i = first; i <= last; i++) if (engine.bitfield.get(i)) have += 1;
    return have / (last - first + 1);
  }

  private emitStats(): void {
    for (const managed of this.torrents.values()) {
      if (managed.activeStreams === 0 && Date.now() - managed.lastActivity > 5_000) continue;
      const stats = this.getStats(managed.infoHash);
      if (stats) this.emit('stats', stats);
    }
  }

  private sweepIdle(): void {
    const now = Date.now();
    for (const managed of this.torrents.values()) {
      if (managed.activeStreams > 0) continue;
      if (now - managed.lastActivity < this.options.idleTimeoutMs) continue;
      log.info(`Torrent ${managed.infoHash} ocioso; liberando.`);
      void this.destroy(managed.infoHash);
    }
  }
}
