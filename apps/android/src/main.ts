import { setLogSink } from '@kino/engine';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { Api } from '../../app/src/api.js';
import { Kino } from '../../app/src/main/kino.js';
import { AndroidHost, type Command } from './host.js';

/*
 * O motor do KINO dentro do aplicativo de Android. As telas e a parte nativa conversam com ele por um
 * servidor local; o endereço leva uma chave sorteada a cada abertura, que outros aplicativos não conhecem.
 */

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Falta ${name}.`);
  return value;
}

const BASE = `/${setting('KINO_KEY')}/`;
const PORT = Number(setting('KINO_PORT'));
const WEB = setting('KINO_WEB');
const FILES = setting('KINO_FILES');
const CACHE = setting('TMPDIR');
const MAX_BODY = 1024 * 1024;
const PING_MS = 20_000;
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2' };
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src http: https: blob: data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'";

type NativeEvent =
  | { event: 'fullscreen' | 'focus'; on: boolean }
  | { event: 'mpv-exit'; id: number; code: number }
  | { event: 'pause' | 'play' | 'next' | 'closed' };

const views = new Set<{ name: string; response: http.ServerResponse }>();
let native: http.ServerResponse | null = null;
/** Pedidos feitos antes de o aplicativo se conectar. */
const early: Command[] = [];

function send(command: Command): void {
  if (native) native.write(`${JSON.stringify(command)}\n`);
  else early.push(command);
}

function show(view: 'main' | 'all', name: string, data: unknown): void {
  const line = `data: ${JSON.stringify({ name, data })}\n\n`;
  for (const { name: target, response } of views) if (view === 'all' || target === view) response.write(line);
}

fs.mkdirSync(Kino.dataDir(), { recursive: true });
const log = fs.createWriteStream(path.join(Kino.dataDir(), 'kino.log'), { flags: 'w' });
setLogSink((_level, line) => log.write(`${line}\n`));

const host = new AndroidHost(send, show, FILES, CACHE);
const kino = new Kino(host);
const { api, engine } = kino;

function onNative(message: NativeEvent): void {
  switch (message.event) {
    case 'fullscreen':
      kino.setFullscreen(message.on);
      return;
    case 'focus':
      host.setFocused(message.on);
      // Sozinho, o vídeo espera a pessoa voltar; na sala, os outros continuam assistindo.
      if (!message.on && !engine.room) control('pause');
      return;
    case 'mpv-exit':
      host.mpvExited(message.id, message.code);
      return;
    case 'pause':
    case 'play':
      control(message.event);
      return;
    case 'next':
      void Promise.resolve(api.next()).catch(() => undefined);
      return;
    case 'closed':
      void Promise.allSettled([engine.leaveRoom(), Promise.resolve(api.stop())]);
  }
}

function control(type: 'pause' | 'play'): void {
  if (!engine.playback.current) return;
  engine.player.execute({ type }).catch(() => undefined);
}

async function read(request: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new Error('Pedido grande demais.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function answer(request: http.IncomingMessage): Promise<unknown> {
  try {
    const { method, args } = (await read(request)) as { method: keyof Api; args: unknown[] };
    if (!Object.hasOwn(api, method)) return { error: 'Pedido recusado.' };
    const value = await (api[method] as (...args: unknown[]) => unknown)(...args);
    return value instanceof Uint8Array ? { bytes: Buffer.from(value).toString('base64') } : { value: value ?? null };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

function serveFile(name: string, response: http.ServerResponse): void {
  let content: string | Buffer;
  try {
    content = fs.readFileSync(path.join(WEB, name));
  } catch {
    response.writeHead(404).end();
    return;
  }
  const type = path.extname(name);
  if (type === '.html') {
    content = content.toString('utf8').replace('<link ', '<script src="bridge.js"></script>\n<link ');
    // A TV tem interface própria, no estilo dos players de IPTV; celular e tablet usam a do computador.
    if (process.env.KINO_TV) content = content.replace('<html ', '<html data-tv ').replace('</head>', '<link rel="stylesheet" href="iptv.css">\n</head>');
  }
  response.writeHead(200, { 'Content-Type': TYPES[type]!, 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' }).end(content);
}

function stream(response: http.ServerResponse, type: string, ping: string, closed: () => void): void {
  response.socket?.setNoDelay(true);
  response.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  response.write(ping);
  const timer = setInterval(() => response.write(ping), PING_MS);
  response.on('close', () => {
    clearInterval(timer);
    closed();
  });
}

const server = http.createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (!url.pathname.startsWith(BASE)) {
    response.writeHead(404).end();
    return;
  }
  const route = `${request.method} ${url.pathname.slice(BASE.length)}`;
  if (route === 'POST call') {
    void answer(request).then((result) => response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(result)));
  } else if (route === 'GET events') {
    const view = { name: url.searchParams.get('view') ?? '', response };
    stream(response, 'text/event-stream', ': \n\n', () => views.delete(view));
    views.add(view);
  } else if (route === 'GET native') {
    native?.end();
    stream(response, 'application/x-ndjson', '\n', () => {
      if (native === response) native = null;
    });
    native = response;
    for (const command of early.splice(0)) send(command);
  } else if (route === 'POST native') {
    void read(request).then(
      (message) => {
        onNative(message as NativeEvent);
        response.writeHead(204).end();
      },
      () => response.writeHead(400).end(),
    );
  } else {
    const file = /^GET ([\w-]+\.(?:html|css|js|woff2))$/.exec(route)?.[1];
    if (file) serveFile(file, response);
    else response.writeHead(404).end();
  }
});

process.on('uncaughtException', (err) => log.write(`Falha inesperada: ${err.stack ?? err}\n`));
process.on('unhandledRejection', (err) => log.write(`Falha inesperada: ${err instanceof Error ? err.stack : String(err)}\n`));

server.listen(PORT, '127.0.0.1');
void kino.start();
