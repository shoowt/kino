import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { INITIAL_PLAYER_STATE, type NowPlaying, type PlayerCommand, type PlayerState, type PlayerStatus } from '@kino/shared';
import { PlayerError, type LoadOptions, type PlayerEvents } from '../mpv/MpvController.js';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { createLogger } from '../util/logger.js';
import { youtubeId } from '../links/youtube.js';
import { openBrowser } from './openBrowser.js';
import { playerPage } from './page.js';

const log = createLogger('web');

/** Recarregar a página derruba a conexão por um instante; só depois disso a aba conta como fechada. */
const TAB_GRACE_MS = 3_000;
/** Tempo para a aba aparecer antes de abrir outra. */
const REOPEN_MS = 20_000;
/** Sem notícias da página por mais que isso, a posição para de avançar sozinha. */
const MAX_EXTRAPOLATION_MS = 3_000;
const HEARTBEAT_MS = 15_000;
const MAX_BODY = 16_384;

interface Report {
  ended: boolean;
  buffering: boolean;
  paused: boolean;
  position: number;
  duration: number;
  volume: number;
  muted: boolean;
  speed: number;
  ahead: number;
}

interface Current {
  seq: number;
  video: string;
  title: string;
  start: number;
  paused: boolean;
  /** Já começou a tocar pelo menos uma vez. */
  opened: boolean;
  settle: ((err?: Error) => void) | null;
}

function finite(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function describeError(code: unknown): string {
  if (code === 101 || code === 150) return 'O dono desse vídeo não permite assistir fora do site do YouTube.';
  if (code === 100) return 'Esse vídeo foi removido ou é privado.';
  if (code === 2) return 'Link do YouTube inválido.';
  if (code === 'offline') return 'O YouTube não respondeu. Verifique a internet e tente de novo.';
  return `O YouTube não conseguiu tocar esse vídeo (erro ${String(code).slice(0, 10)}).`;
}

/**
 * Toca vídeos do YouTube no player oficial, em uma aba do navegador, com a mesma interface do mpv.
 * O servidor só atende este computador, em um endereço secreto que muda a cada execução.
 */
export class WebPlayer extends TypedEmitter<PlayerEvents> {
  private readonly token = randomBytes(12).toString('base64url');
  private server: http.Server | null = null;
  private starting: Promise<void> | null = null;
  private port = 0;
  private tab: http.ServerResponse | null = null;
  private goneTimer: NodeJS.Timeout | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private openedBrowserAt = -Infinity;

  private media: NowPlaying | null = null;
  private loading = false;
  private lastError: string | null = null;
  private current: Current | null = null;
  private nextSeq = 1;
  private report: Report | null = null;
  private reportedAt = 0;

  constructor(private readonly options: { browser: string | null; openPage: ((url: string) => void) | null }) {
    super();
  }

  get isRunning(): boolean {
    return this.current !== null || this.tab !== null;
  }

  /** Endereço da aba, para quem precisar abrir à mão. */
  get url(): string {
    return `http://127.0.0.1:${this.port}/${this.token}/`;
  }

  getState(): PlayerState {
    const { report } = this;
    return {
      ...INITIAL_PLAYER_STATE,
      status: this.status(),
      paused: report?.paused ?? this.current?.paused ?? false,
      position: this.position(),
      duration: report && report.duration > 0 ? report.duration : null,
      volume: report?.volume ?? INITIAL_PLAYER_STATE.volume,
      muted: report?.muted ?? false,
      speed: report?.speed ?? 1,
      buffering: { active: this.loading || report?.buffering === true, percent: null, cacheAheadSeconds: report?.ahead ?? null },
      media: this.media,
      error: this.lastError,
      updatedAt: Date.now(),
    };
  }

  setMedia(media: NowPlaying | null): void {
    this.media = media;
    if (!media) this.drop();
    this.emitState();
  }

  setPreparing(preparing: boolean, error: string | null = null): void {
    this.loading = preparing;
    this.lastError = error;
    this.emitState();
  }

  /** Prepara o servidor, para `url` já valer antes de a aba abrir. */
  start(): Promise<void> {
    this.starting ??= this.listen().catch((err: unknown) => {
      this.starting = null;
      throw err;
    });
    return this.starting;
  }

  /** Pede o vídeo à aba e aguarda ele começar de fato, depois do clique inicial e de anúncios. */
  async load(url: string, options: LoadOptions = {}): Promise<void> {
    const video = youtubeId(new URL(url));
    if (!video) throw new PlayerError('Link do YouTube inválido.');
    await this.start();
    this.drop();
    this.loading = true;
    this.lastError = null;
    const current: Current = {
      seq: this.nextSeq++,
      video,
      title: options.title ?? 'YouTube',
      start: options.startTime ?? 0,
      paused: options.paused === true,
      opened: false,
      settle: null,
    };
    this.current = current;
    this.emitState();

    let timer: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        current.settle = (err) => (err ? reject(err) : resolve());
        timer = setTimeout(() => reject(new PlayerError('O vídeo não começou no navegador.')), options.timeoutMs ?? 5 * 60_000);
        if (this.tab) this.sendLoad(current);
        else if (Date.now() - this.openedBrowserAt > REOPEN_MS) {
          this.openedBrowserAt = Date.now();
          if (this.options.openPage) this.options.openPage(this.url);
          else if (this.options.browser !== '0') openBrowser(this.url, this.options.browser);
        }
      });
    } catch (err) {
      if (this.current === current) {
        this.drop();
        this.loading = false;
        this.lastError = (err as Error).message;
        this.emitState();
      }
      throw err;
    } finally {
      clearTimeout(timer);
      current.settle = null;
    }
  }

  async execute(command: PlayerCommand): Promise<void> {
    if (command.type === 'stop') {
      this.media = null;
      this.loading = false;
      this.lastError = null;
      this.drop();
      this.emitState();
      return;
    }
    if (!this.tab) throw new PlayerError('A aba do navegador ainda não abriu.');
    switch (command.type) {
      case 'play':
      case 'pause':
        if (this.current) this.current.paused = command.type === 'pause';
        this.send({ type: command.type });
        return;
      case 'togglePause':
        this.send({ type: 'toggle' });
        return;
      case 'seek':
        if (!Number.isFinite(command.position)) throw new PlayerError('Posição de seek inválida.');
        if (this.loading || !this.current?.opened) return;
        this.emit('seek');
        this.send({ type: 'seek', position: command.position, mode: command.mode ?? 'absolute' });
        return;
      case 'setVolume':
        this.send({ type: 'volume', value: command.volume });
        return;
      case 'changeVolume':
        this.send({ type: 'volume', delta: command.delta });
        return;
      case 'setMuted':
        this.send({ type: 'mute', value: command.muted });
        return;
      case 'setSpeed':
        this.send({ type: 'speed', value: Math.min(2, Math.max(0.25, command.speed)) });
        return;
      case 'setFullscreen':
        throw new PlayerError('Use o botão de tela cheia na aba do navegador.');
      default:
        throw new PlayerError('No YouTube, use os botões do próprio player.');
    }
  }

  async currentPosition(): Promise<number | null> {
    return this.report ? this.position() : null;
  }

  async shutdown(): Promise<void> {
    const { server } = this;
    this.server = null;
    this.drop();
    if (this.goneTimer) clearTimeout(this.goneTimer);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.removeAllListeners();
    if (!server) return;
    const { tab } = this;
    if (tab) {
      this.send({ type: 'bye' });
      this.tab = null;
      await new Promise<void>((resolve) => {
        tab.end(() => resolve());
        setTimeout(resolve, 500).unref();
      });
    }
    server.closeAllConnections();
    server.close();
  }

  private position(): number {
    const { report } = this;
    if (!report) return this.current?.start ?? 0;
    const running = !report.paused && !report.buffering && !report.ended && !this.loading;
    if (!running) return report.position;
    const elapsed = Math.min(performance.now() - this.reportedAt, MAX_EXTRAPOLATION_MS) / 1_000;
    const position = report.position + elapsed * report.speed;
    return report.duration > 0 ? Math.min(position, report.duration) : position;
  }

  private status(): PlayerStatus {
    if (this.loading) return 'loading';
    if (this.lastError) return 'error';
    const { report } = this;
    if (!this.media || !report) return 'idle';
    if (report.ended) return 'ended';
    if (report.buffering) return 'buffering';
    return report.paused ? 'paused' : 'playing';
  }

  /** Esquece o vídeo atual e limpa a aba. */
  private drop(): void {
    const { current } = this;
    this.current = null;
    this.report = null;
    if (!current) return;
    this.send({ type: 'stop' });
    current.settle?.(new PlayerError('Reprodução interrompida.'));
  }

  private emitState(): void {
    this.emit('state', this.getState());
  }

  private send(message: object): void {
    this.tab?.write(`data: ${JSON.stringify(message)}\n\n`);
  }

  private sendLoad({ seq, video, title, start, paused }: Current): void {
    this.send({ type: 'load', seq, video, title, start, paused });
  }

  private async listen(): Promise<void> {
    const server = http.createServer((req, res) => this.handle(req, res));
    server.requestTimeout = 0;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    this.heartbeat = setInterval(() => this.tab?.write(':\n\n'), HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    // Conferir o Host impede que um site aponte o próprio domínio para este servidor.
    const base = `/${this.token}/`;
    if (req.headers.host !== `127.0.0.1:${this.port}` || !req.url?.startsWith(base)) {
      res.writeHead(404).end();
      return;
    }
    const route = `${req.method} ${req.url.slice(base.length)}`;
    if (route === 'GET ') this.servePage(res);
    else if (route === 'GET events') this.attach(res);
    else if (route === 'POST state') this.receive(req, res);
    else res.writeHead(404).end();
  }

  private servePage(res: http.ServerResponse): void {
    const nonce = randomBytes(16).toString('base64');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      // O YouTube recusa tocar sem saber a origem da página; o endereço completo não é enviado.
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}' https://www.youtube.com; style-src 'nonce-${nonce}'; frame-src https://www.youtube.com; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'`,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(playerPage(nonce, this.options.openPage !== null));
  }

  private attach(res: http.ServerResponse): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    res.write('retry: 500\n\n');
    if (this.goneTimer) clearTimeout(this.goneTimer);
    this.goneTimer = null;
    if (this.tab) {
      this.send({ type: 'replaced' });
      this.tab.end();
    }
    this.tab = res;
    res.on('close', () => {
      if (this.tab !== res) return;
      this.tab = null;
      this.goneTimer = setTimeout(() => this.onTabClosed(), TAB_GRACE_MS);
    });

    const { current } = this;
    if (!current) return;
    if (current.opened) {
      // A página foi recarregada: continua de onde estava.
      current.start = this.report?.ended ? 0 : this.position();
      current.paused = this.report?.paused ?? current.paused;
      current.opened = false;
      current.seq = this.nextSeq++;
      this.loading = true;
      this.emit('recovering');
      this.emitState();
    }
    this.sendLoad(current);
  }

  private onTabClosed(): void {
    this.goneTimer = null;
    this.openedBrowserAt = -Infinity;
    if (!this.current) return;
    log.info('A aba do navegador foi fechada.');
    this.media = null;
    this.loading = false;
    const { settle } = this.current;
    this.current = null;
    this.report = null;
    this.emit('exited');
    settle?.(new PlayerError('A aba do navegador foi fechada.'));
    this.emitState();
  }

  private receive(req: http.IncomingMessage, res: http.ServerResponse): void {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      body += chunk;
      if (body.length > MAX_BODY) req.destroy();
    });
    req.on('end', () => {
      res.writeHead(204).end();
      try {
        this.onReport(JSON.parse(body) as Record<string, unknown>);
      } catch {
        log.debug('Mensagem inválida da aba.');
      }
    });
  }

  private onReport(raw: Record<string, unknown>): void {
    const { current } = this;
    if (!current || raw.seq !== current.seq) return;
    const events = Array.isArray(raw.events) ? (raw.events as Array<{ type?: unknown; code?: unknown } | null>) : [];
    const failure = events.find((e) => e?.type === 'error');
    if (failure) {
      const error = new PlayerError(describeError(failure.code));
      if (current.settle) current.settle(error);
      else {
        this.lastError = error.message;
        this.loading = false;
        this.emitState();
      }
      return;
    }
    if (raw.phase !== 'active') return;

    const wasEnded = this.report?.ended === true;
    this.report = {
      ended: raw.ended === true,
      buffering: raw.buffering === true,
      paused: raw.paused === true,
      position: Math.max(0, finite(raw.position)),
      duration: Math.max(0, finite(raw.duration)),
      volume: finite(raw.volume, 100),
      muted: raw.muted === true,
      speed: finite(raw.speed, 1),
      ahead: Math.max(0, finite(raw.ahead)),
    };
    this.reportedAt = performance.now();

    if (!current.opened) {
      current.opened = true;
      this.loading = false;
      this.emit('opened');
      this.emitState();
      this.emit('restart');
      current.settle?.();
    }
    for (const event of events) {
      if (event?.type === 'seek') this.emit('seek');
      else if (event?.type === 'restart') this.emit('restart');
    }
    this.emitState();
    if (this.report?.ended && !wasEnded) this.emit('ended');
  }
}
