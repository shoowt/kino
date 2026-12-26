import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RoomGuest } from '../room/RoomGuest.js';
import type { RoomHost } from '../room/RoomHost.js';
import type { RoomView } from '../room/protocol.js';
import { createLogger, errorMessage } from '../util/logger.js';
import { openBrowser } from './openBrowser.js';
import { sharePage } from './sharePage.js';

const log = createLogger('share');

const HEARTBEAT_MS = 15_000;
/** Tempo para a aba aparecer antes de abrir outra. */
const REOPEN_MS = 20_000;
/** O mesmo limite das mensagens da sala. */
const MAX_BODY = 64_000;

/**
 * Mostra a transmissão de tela da sala em uma aba do navegador, para quem usa o terminal.
 * A aba recebe a imagem direto de quem transmite; daqui só passam as mensagens que combinam a conexão.
 * O servidor só atende este computador, em um endereço secreto que muda a cada sala.
 */
export class ShareTab {
  private readonly token = randomBytes(12).toString('base64url');
  private readonly offs: Array<() => void>;
  private server: http.Server | null = null;
  private starting: Promise<void> | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private port = 0;
  private tab: http.ServerResponse | null = null;
  private openedAt = -Infinity;
  /** Transmissão que a aba já conhece, em JSON. */
  private current = 'null';
  private closed = false;

  constructor(private readonly options: { room: RoomHost | RoomGuest; browser: string | null }) {
    const { room } = options;
    this.offs = [
      room.on('change', (view) => this.follow(view)),
      room.on('signal', ({ from, data }) => {
        if (from === room.view.share?.by) this.send({ type: 'signal', data });
      }),
      room.on('closed', () => this.close()),
    ];
    this.follow(room.view);
  }

  /** Endereço da aba, para quem precisar abrir à mão; `null` enquanto ninguém transmitiu. */
  get url(): string | null {
    return this.port ? `http://127.0.0.1:${this.port}/${this.token}/` : null;
  }

  /** Abre a aba, mesmo que já exista uma: a mais nova assume. */
  open(): void {
    void this.start()
      .then(() => {
        if (this.closed || !this.url) return;
        this.openedAt = Date.now();
        if (this.options.browser !== '0') openBrowser(this.url, this.options.browser);
      })
      .catch((err: unknown) => log.warn(`Aba da transmissão: ${errorMessage(err)}`));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const off of this.offs) off();
    if (this.heartbeat) clearInterval(this.heartbeat);
    const { server, tab } = this;
    this.tab = null;
    if (!server) return;
    server.close();
    if (!tab) {
      server.closeAllConnections();
      return;
    }
    tab.end(`data: ${JSON.stringify({ type: 'bye' })}\n\n`, () => server.closeAllConnections());
    setTimeout(() => server.closeAllConnections(), 500).unref();
  }

  private follow(view: RoomView): void {
    const { share } = view;
    const next = JSON.stringify(share && { by: share.by, title: share.title, name: view.people.find((p) => p.id === share.by)?.name ?? 'Alguém' });
    if (next === this.current) return;
    const started = this.current === 'null';
    this.current = next;
    this.sendShare();
    if (share && started && !this.tab && Date.now() - this.openedAt > REOPEN_MS) this.open();
  }

  private send(message: object): void {
    this.tab?.write(`data: ${JSON.stringify(message)}\n\n`);
  }

  private sendShare(): void {
    this.send({ type: 'share', share: JSON.parse(this.current) as unknown });
  }

  private start(): Promise<void> {
    this.starting ??= this.listen().catch((err: unknown) => {
      this.starting = null;
      throw err;
    });
    return this.starting;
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
    if (this.closed) {
      server.close();
      return;
    }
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
    else if (route === 'POST signal') this.receive(req, res);
    else res.writeHead(404).end();
  }

  private servePage(res: http.ServerResponse): void {
    const nonce = randomBytes(16).toString('base64');
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; media-src blob: mediastream:; base-uri 'none'; frame-ancestors 'none'`,
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(sharePage(nonce));
  }

  private attach(res: http.ServerResponse): void {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    res.write('retry: 500\n\n');
    if (this.tab) {
      this.send({ type: 'replaced' });
      this.tab.end();
    }
    this.tab = res;
    res.on('close', () => {
      if (this.tab !== res) return;
      this.tab = null;
      this.openedAt = -Infinity;
    });
    this.sendShare();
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
      const { room } = this.options;
      const { share } = room.view;
      if (!this.closed && share && body) room.signal(share.by, body);
    });
  }
}
