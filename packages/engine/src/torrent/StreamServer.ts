import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { LiveRelay } from '../live/LiveRelay.js';
import { createLogger, errorMessage } from '../util/logger.js';
import { parseRangeHeader } from './range.js';
import { TorrentError, isValidInfoHash, type TorrentEngine } from './TorrentEngine.js';

const log = createLogger('stream-server');

const MIME_TYPES: Record<string, string> = {
  '.mkv': 'video/x-matroska',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.wmv': 'video/x-ms-wmv',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.flv': 'video/x-flv',
  '.ogv': 'video/ogg',
  '.3gp': 'video/3gpp',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.srt': 'application/x-subrip',
  '.vtt': 'text/vtt',
  '.ass': 'text/x-ssa',
  '.ssa': 'text/x-ssa',
};

function mimeFor(fileName: string): string {
  return MIME_TYPES[path.extname(fileName).toLowerCase()] ?? 'application/octet-stream';
}

export interface StreamServerOptions {
  host: string;
  port: number;
}

/**
 * Servidor HTTP local que expõe arquivos de torrent, com suporte a Range Requests, e canais ao vivo.
 *
 * Rotas:
 * - `GET|HEAD /stream/{infoHash}/{fileIdx}[/{nome}]` — conteúdo do arquivo (200 ou 206)
 * - `GET /files/{infoHash}` — lista de arquivos do torrent
 * - `GET /stats/{infoHash}` — estatísticas do swarm
 * - `GET /live/{sessão}/…` — canal ao vivo repetido pelo KINO
 * - `GET /health`
 */
export class StreamServer {
  private server: http.Server | null = null;
  private boundPort: number | null = null;
  readonly live = new LiveRelay(() => this.baseUrl);

  constructor(
    private readonly torrents: TorrentEngine,
    private readonly options: StreamServerOptions,
  ) {}

  async start(): Promise<void> {
    if (this.server) return;
    const server = http.createServer((req, res) => {
      this.handle(req, res).catch((err: unknown) => {
        log.error(`Erro não tratado em ${req.url}: ${errorMessage(err)}`);
        if (!res.headersSent) this.sendJson(res, 500, { error: 'Erro interno.' });
        else res.destroy();
      });
    });
    server.keepAliveTimeout = 65_000;
    server.requestTimeout = 0;

    const listen = (port: number): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, this.options.host, () => {
          server.off('error', reject);
          resolve();
        });
      });
    try {
      await listen(this.options.port);
    } catch (err) {
      // Outra instância do KINO pode estar usando a porta padrão; a URL é interna, qualquer porta serve.
      if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || this.options.port === 0) throw err;
      await listen(0);
    }
    this.server = server;
    this.boundPort = (server.address() as AddressInfo).port;
    log.info(`Servidor de streaming em http://${this.options.host}:${this.boundPort}`);
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    this.live.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  get baseUrl(): string {
    if (this.boundPort === null) throw new Error('StreamServer não iniciado.');
    return `http://${this.options.host}:${this.boundPort}`;
  }

  /** URL consumida pelo MPV. O nome do arquivo no final ajuda o demuxer a detectar o formato. */
  streamUrl(infoHash: string, fileIdx: number, fileName: string): string {
    return `${this.baseUrl}/stream/${infoHash.toLowerCase()}/${fileIdx}/${encodeURIComponent(path.basename(fileName))}`;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Range');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS' });
      res.end();
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      this.sendJson(res, 405, { error: 'Método não permitido.' }, { Allow: 'GET, HEAD, OPTIONS' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://localhost');
    const segments = url.pathname.split('/').filter(Boolean).map((s) => decodeURIComponent(s));
    const [route, infoHash, fileIdxRaw] = segments;

    if (route === 'health') {
      this.sendJson(res, 200, { ok: true });
      return;
    }
    if (route === 'live') {
      try {
        if (await this.live.handle(res, segments.slice(1))) return;
      } catch (err) {
        if (res.headersSent) res.destroy();
        else this.sendJson(res, 502, { error: errorMessage(err) });
        return;
      }
    }
    if (!infoHash || !isValidInfoHash(infoHash)) {
      this.sendJson(res, 404, { error: 'Rota não encontrada.' });
      return;
    }

    try {
      switch (route) {
        case 'stream':
          await this.handleStream(req, res, infoHash, fileIdxRaw);
          return;
        case 'files':
          await this.torrents.ensure(infoHash);
          this.sendJson(res, 200, { files: this.torrents.listFiles(infoHash) });
          return;
        case 'stats': {
          const stats = this.torrents.getStats(infoHash);
          if (!stats) this.sendJson(res, 404, { error: 'Torrent não ativo.' });
          else this.sendJson(res, 200, stats);
          return;
        }
        default:
          this.sendJson(res, 404, { error: 'Rota não encontrada.' });
      }
    } catch (err) {
      const status = err instanceof TorrentError ? 502 : 500;
      if (!res.headersSent) this.sendJson(res, status, { error: errorMessage(err) });
      else res.destroy();
    }
  }

  private async handleStream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    infoHash: string,
    fileIdxRaw: string | undefined,
  ): Promise<void> {
    await this.torrents.ensure(infoHash);
    const requestedIdx = fileIdxRaw !== undefined && /^\d+$/.test(fileIdxRaw) ? Number(fileIdxRaw) : null;
    const fileIdx = this.torrents.resolveFileIndex(infoHash, requestedIdx);
    const file = this.torrents.selectFile(infoHash, fileIdx);
    const size = file.length;

    const baseHeaders: http.OutgoingHttpHeaders = {
      'Accept-Ranges': 'bytes',
      'Content-Type': mimeFor(file.name),
      'Cache-Control': 'no-store',
      'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    };

    const parsed = parseRangeHeader(req.headers.range, size);
    if (parsed.kind === 'unsatisfiable') {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${size}` });
      res.end();
      return;
    }

    const range = parsed.kind === 'range' ? parsed.range : { start: 0, end: size - 1 };
    const length = size === 0 ? 0 : range.end - range.start + 1;

    if (parsed.kind === 'range') {
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${range.start}-${range.end}/${size}`,
        'Content-Length': length,
      });
    } else {
      res.writeHead(200, { ...baseHeaders, 'Content-Length': size });
    }

    if (req.method === 'HEAD' || length === 0) {
      res.end();
      return;
    }

    const source = this.torrents.createReadStream(infoHash, fileIdx, range);
    log.debug(`${req.method} ${file.name} bytes ${range.start}-${range.end}/${size}`);
    try {
      await pipeline(source, res);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ERR_STREAM_PREMATURE_CLOSE' && code !== 'ECONNRESET') {
        log.warn(`Stream interrompido (${file.name}): ${errorMessage(err)}`);
      }
      source.destroy();
    }
  }

  private sendJson(
    res: http.ServerResponse,
    status: number,
    body: unknown,
    headers: http.OutgoingHttpHeaders = {},
  ): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }
}
