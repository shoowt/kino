import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLogger, errorMessage } from '../util/logger.js';
import { parsePlaylist, type MasterPlaylist, type MediaPlaylist, type Segment } from './playlist.js';
import { TsSplicer } from './TsSplicer.js';

const log = createLogger('live');

/** O mesmo nome com que o mpv pede os vídeos. */
const USER_AGENT = 'libmpv';
const CONNECT_TIMEOUT_MS = 12_000;
/** Sem nenhum byte por este tempo, a conexão é dada como perdida. */
const STALL_TIMEOUT_MS = 12_000;
/** Por quanto tempo o KINO insiste num canal que parou de responder. */
const GIVE_UP_MS = 90_000;
/** Intervalo mínimo entre dois pedidos de acesso novo ao canal. */
const RENEW_INTERVAL_MS = 1_000;
const SEGMENT_ATTEMPTS = 4;
/** Pedaços que já saíram da lista e o player ainda pode pedir. */
const REMEMBERED_SEGMENTS = 60;
/** Além desta distância, a numeração é de outro servidor, e não um pequeno atraso. */
const MAX_SEQUENCE_JUMP = 30;
/** Quantos pedaços do servidor novo o player recebe ao trocar. */
const JOIN_SEGMENTS = 3;
/** O canal anterior ainda responde enquanto o novo abre. */
const MAX_SESSIONS = 2;

type Headers = Record<string, string>;

export interface LiveSource {
  url: string;
  live: boolean;
}

interface Connection {
  response: Response;
  /** Próximo trecho, ou `null` no fim. Falha se o servidor parar de mandar. */
  read(): Promise<Uint8Array | null>;
  close(): void;
}

async function connect(url: string, headers: Headers): Promise<Connection> {
  const controller = new AbortController();
  const within = async <T>(ms: number, action: Promise<T>): Promise<T> => {
    const timer = setTimeout(() => controller.abort(new Error('o servidor parou de responder')), ms);
    try {
      return await action;
    } finally {
      clearTimeout(timer);
    }
  };
  const response = await within(CONNECT_TIMEOUT_MS, fetch(url, { headers, signal: controller.signal }));
  const reader = response.body?.getReader();
  return {
    response,
    read: async () => {
      const next = await within(STALL_TIMEOUT_MS, reader?.read() ?? Promise.resolve({ done: true as const, value: undefined }));
      return next.done ? null : next.value;
    },
    close: () => controller.abort(),
  };
}

async function readAll(connection: Connection, first: Uint8Array | null = null): Promise<string> {
  const parts = first ? [first] : [];
  for (let part = await connection.read(); part; part = await connection.read()) parts.push(part);
  return Buffer.concat(parts).toString('utf8');
}

const isPlaylist = (text: string): boolean => text.trimStart().startsWith('#EXTM3U');

/** Sem isto, um pedaço com número trocado seria decifrado com a chave errada. */
function withIv(tag: string, seq: number): string {
  return /^#EXT-X-KEY:.*METHOD=AES-128/.test(tag) && !/\bIV=/.test(tag) ? `${tag},IV=0x${seq.toString(16).padStart(32, '0')}` : tag;
}

function extensionOf(url: string): string {
  return /\.(ts|m4s|mp4|m4a|m4v|aac|mp3|ac3|vtt|webvtt)$/i.exec(new URL(url).pathname)?.[0].toLowerCase() ?? '.ts';
}

/** Uma das listas do canal: a única ou a de uma qualidade ou idioma. */
class Feed {
  /** Endereço que está valendo, depois dos redirecionamentos; `null` pede um novo. */
  private location: string | null = null;
  private loading: Promise<void> | null = null;
  private window: Segment[] = [];
  private version = 3;
  private targetDuration = 6;
  private finished = false;
  private readonly known = new Map<number, string>();
  /** Chaves e cabeçalhos, pelo endereço sem a permissão, que muda a cada renovação. */
  private readonly assets = new Map<string, { name: string; url: string }>();
  private offset = 0;
  /** Primeiro pedaço do servidor atual. */
  private joined = Number.NEGATIVE_INFINITY;
  private renewedAt = Number.NEGATIVE_INFINITY;
  private advancedAt = Date.now();
  private answeredAt = Date.now();

  constructor(
    private readonly channel: { url: string; headers: Headers },
    private readonly index: number | null,
  ) {}

  /** A lista para o player, com os pedaços pedidos ao KINO. */
  async playlist(): Promise<string> {
    // Uma lista parada por muito tempo costuma ser um servidor travado.
    const stuck = Date.now() - this.advancedAt > this.targetDuration * 4_000;
    try {
      await this.refresh(stuck);
      this.answeredAt = Date.now();
    } catch (err) {
      log.debug(`Lista do canal: ${errorMessage(err)}`);
      if (this.window.length === 0 || Date.now() - this.answeredAt > GIVE_UP_MS) {
        // Ao tentar de novo, o canal ganha outro prazo.
        this.answeredAt = Date.now();
        throw err;
      }
    }
    const lines = ['#EXTM3U', `#EXT-X-VERSION:${this.version}`, `#EXT-X-TARGETDURATION:${this.targetDuration}`, `#EXT-X-MEDIA-SEQUENCE:${this.window[0]?.seq ?? 0}`];
    let sticky = '';
    for (const { seq, tags, url } of this.window) {
      const own = tags.filter((tag) => /^#EXT-X-(KEY|MAP)\b/.test(tag));
      if (own.join('\n') !== sticky) lines.push(...own);
      sticky = own.join('\n');
      lines.push(...tags.filter((tag) => !own.includes(tag)), `${seq}${extensionOf(url)}`);
    }
    if (this.finished) lines.push('#EXT-X-ENDLIST');
    return `${lines.join('\n')}\n`;
  }

  /** O endereço atual de um pedaço, de uma chave ou de um cabeçalho. */
  find(name: string): string | undefined {
    if (name.startsWith('x')) return [...this.assets.values()].find((asset) => asset.name === name)?.url;
    return this.known.get(Number.parseInt(name, 10));
  }

  /** Busca a lista de novo. Se a permissão venceu, ou com `renew`, pede outra ao canal. */
  refresh(renew = false): Promise<void> {
    if (renew && Date.now() - this.renewedAt > RENEW_INTERVAL_MS) this.location = null;
    this.loading ??= this.load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async load(): Promise<void> {
    if (this.location) {
      const found = await this.fetchList(this.location).catch(() => null);
      if (found?.kind === 'media') {
        this.accept(found);
        return;
      }
      this.location = null;
    }
    this.renewedAt = Date.now();
    let list = await this.fetchList(this.channel.url, true);
    if (this.index !== null) {
      const url = list.kind === 'master' ? list.urls[this.index] : undefined;
      if (url) list = await this.fetchList(url, true);
    }
    if (list.kind !== 'media') throw new Error('o canal mudou de formato');
    this.accept(list);
  }

  private async fetchList(url: string, remember = false): Promise<MediaPlaylist | MasterPlaylist> {
    const connection = await connect(url, this.channel.headers);
    try {
      if (!connection.response.ok) throw new Error(`HTTP ${connection.response.status}`);
      const text = await readAll(connection);
      if (!isPlaylist(text)) throw new Error('a resposta não é uma lista');
      const location = connection.response.url || url;
      if (remember) this.location = location;
      return parsePlaylist(text, location);
    } finally {
      connection.close();
    }
  }

  accept(list: MediaPlaylist, location: string | null = null): void {
    if (location) this.location = location;
    if (list.segments.length === 0) throw new Error('a lista veio vazia');
    const last = this.window.at(-1)?.seq ?? null;
    const [first, end] = [list.segments[0]!.seq + this.offset, list.segments.at(-1)!.seq + this.offset];
    if (last !== null && (first > last + MAX_SEQUENCE_JUMP || end < last - MAX_SEQUENCE_JUMP)) {
      // Outro servidor, com outra numeração: segue a contagem que o player já conhece, perto do ao vivo.
      this.offset += last + 1 - Math.max(first, end - JOIN_SEGMENTS + 1);
      this.joined = last + 1;
    }
    const segments = list.segments.filter(({ seq }) => seq + this.offset >= this.joined).map(({ seq, tags, url }) => ({
      seq: seq + this.offset,
      tags: [...(seq + this.offset === this.joined ? ['#EXT-X-DISCONTINUITY'] : []), ...tags.map((tag) => this.localTag(withIv(tag, seq)))],
      url,
    }));
    for (const { seq, url } of segments) this.known.set(seq, url);
    for (const seq of this.known.keys()) {
      if (this.known.size <= REMEMBERED_SEGMENTS) break;
      this.known.delete(seq);
    }
    // Um servidor um pouco atrasado não faz a lista andar para trás.
    if (segments.length === 0 || (last !== null && segments.at(-1)!.seq < last)) return;
    if (last === null || segments.at(-1)!.seq > last) this.advancedAt = Date.now();
    this.window = segments;
    this.version = list.version;
    this.targetDuration = Math.max(1, list.targetDuration);
    this.finished = list.finished;
  }

  private localTag(tag: string): string {
    if (!/^#EXT-X-(KEY|MAP)\b/.test(tag)) return tag;
    return tag.replace(/URI="(https?:[^"]*)"/, (_, url: string) => {
      const { origin, pathname } = new URL(url);
      const known = this.assets.get(origin + pathname);
      const name = known?.name ?? `x${this.assets.size}${extensionOf(url)}`;
      this.assets.set(origin + pathname, { name, url });
      return `URI="${name}"`;
    });
  }
}

interface Session {
  id: string;
  headers: Headers;
  url: string;
  master: MasterPlaylist | null;
  feeds: Map<string, Feed>;
  /** Conexão aberta para reconhecer o canal, que o player aproveita. */
  opened: { connection: Connection; first: Uint8Array } | null;
}

/**
 * Repete um canal ao vivo para o player. As permissões desses canais vencem em segundos e a
 * conexão cai; o player tomaria isso pelo fim do vídeo. Aqui o KINO pede outra e continua do
 * mesmo ponto, sem que o player perceba.
 */
export class LiveRelay {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly baseUrl: () => string) {}

  /** Diz se o endereço é de uma transmissão e, se for, por onde o player deve abri-la. */
  async open(url: string, headers: Headers): Promise<LiveSource> {
    const sent: Headers = { 'user-agent': USER_AGENT, 'accept-encoding': 'identity' };
    for (const [name, value] of Object.entries(headers)) sent[name.toLowerCase()] = value;
    const connection = await connect(url, sent);
    let keep = false;
    try {
      const { response } = connection;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const first = await connection.read();
      if (!first) throw new Error('o canal não mandou nada');
      const session: Session = { id: randomBytes(8).toString('hex'), headers: sent, url, master: null, feeds: new Map(), opened: null };

      if (isPlaylist(Buffer.from(first.subarray(0, 64)).toString('latin1'))) {
        const location = response.url || url;
        const list = parsePlaylist(await readAll(connection, first), location);
        if (list.kind === 'master') {
          session.master = list;
          list.urls.forEach((_, index) => session.feeds.set(String(index), new Feed(session, index)));
          if (await this.isRecorded(list, sent)) return { url, live: false };
        } else {
          if (list.finished) return { url, live: false };
          const feed = new Feed(session, null);
          feed.accept(list, location);
          session.feeds.set('0', feed);
        }
        this.add(session);
        return { url: `${this.baseUrl()}/live/${session.id}/${session.master ? '' : '0/'}index.m3u8`, live: true };
      }

      // Com tamanho conhecido é um arquivo, que o player abre melhor sozinho.
      if (response.headers.has('content-length') || response.headers.get('accept-ranges') === 'bytes') return { url, live: false };
      if (first[0] !== 0x47) return { url, live: true };
      session.opened = { connection, first };
      keep = true;
      this.add(session);
      return { url: `${this.baseUrl()}/live/${session.id}/canal.ts`, live: true };
    } finally {
      if (!keep) connection.close();
    }
  }

  private async isRecorded(master: MasterPlaylist, headers: Headers): Promise<boolean> {
    const connection = await connect(master.urls.at(-1)!, headers);
    try {
      const list = parsePlaylist(await readAll(connection), connection.response.url);
      return list.kind === 'media' && list.finished;
    } finally {
      connection.close();
    }
  }

  private add(session: Session): void {
    this.sessions.set(session.id, session);
    for (const [id, old] of this.sessions) {
      if (this.sessions.size <= MAX_SESSIONS) break;
      old.opened?.connection.close();
      this.sessions.delete(id);
    }
  }

  close(): void {
    for (const session of this.sessions.values()) session.opened?.connection.close();
    this.sessions.clear();
  }

  /** Atende `/live/{sessão}/…`; devolve `false` se o endereço não existe. */
  async handle(res: http.ServerResponse, [id = '', part = '', name = '']: string[]): Promise<boolean> {
    const session = this.sessions.get(id);
    if (!session) return false;
    if (part === 'canal.ts') {
      await this.sendStream(session, res);
      return true;
    }
    if (part === 'index.m3u8' && session.master) {
      this.sendList(res, `${session.master.lines.join('\n').replace(/\{(\d+)\}/g, '$1/index.m3u8')}\n`);
      return true;
    }
    const feed = session.feeds.get(part);
    if (!feed) return false;
    if (name === 'index.m3u8') this.sendList(res, await feed.playlist());
    else await this.sendPiece(session, feed, name, res);
    return true;
  }

  private sendList(res: http.ServerResponse, text: string): void {
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Content-Length': Buffer.byteLength(text), 'Cache-Control': 'no-store' });
    res.end(text);
  }

  /** Repassa um pedaço. Se a permissão vencer no meio, renova e continua do byte em que parou. */
  private async sendPiece(session: Session, feed: Feed, name: string, res: http.ServerResponse): Promise<void> {
    let sent = 0;
    for (let attempt = 0; attempt < SEGMENT_ATTEMPTS && !res.destroyed; attempt++) {
      if (attempt > 0) {
        await sleep((attempt - 1) * 700);
        await feed.refresh(true).catch(() => undefined);
      }
      const url = feed.find(name);
      if (!url) break;
      let connection: Connection | null = null;
      const abandon = (): void => connection?.close();
      res.once('close', abandon);
      try {
        connection = await connect(url, session.headers);
        const { response } = connection;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        if (!res.headersSent) {
          const length = response.headers.has('content-encoding') ? null : response.headers.get('content-length');
          res.writeHead(200, { 'Content-Type': response.headers.get('content-type') ?? 'video/mp2t', 'Cache-Control': 'no-store', ...(length ? { 'Content-Length': length } : {}) });
        }
        let skip = sent;
        for (let part = await connection.read(); part; part = await connection.read()) {
          const fresh = part.subarray(Math.min(skip, part.length));
          skip -= part.length - fresh.length;
          if (fresh.length === 0) continue;
          sent += fresh.length;
          await this.write(res, fresh);
        }
        res.end();
        return;
      } catch (err) {
        log.debug(`Pedaço ${name}, tentativa ${attempt + 1}: ${errorMessage(err)}`);
      } finally {
        res.off('close', abandon);
        connection?.close();
      }
    }
    if (res.destroyed) return;
    if (res.headersSent) res.destroy();
    else res.writeHead(404).end();
  }

  /** Repassa uma transmissão contínua, reconectando sempre que ela cair. */
  private async sendStream(session: Session, res: http.ServerResponse): Promise<void> {
    const splicer = new TsSplicer();
    let current: Connection | null = session.opened?.connection ?? null;
    let first = session.opened?.first ?? null;
    session.opened = null;
    res.on('close', () => current?.close());
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Cache-Control': 'no-store' });
    let sentAt = Date.now();
    for (let failures = 0; !res.destroyed && Date.now() - sentAt < GIVE_UP_MS; ) {
      try {
        current ??= await connect(session.url, session.headers);
        if (res.destroyed) break;
        if (!current.response.ok) throw new Error(`HTTP ${current.response.status}`);
        for (let part = first ?? (await current.read()); part; part = await current.read()) {
          first = null;
          const fresh = splicer.push(part);
          if (fresh.length === 0) continue;
          await this.write(res, fresh);
          sentAt = Date.now();
          failures = 0;
        }
      } catch (err) {
        log.debug(`Canal: ${errorMessage(err)}`);
      }
      current?.close();
      current = null;
      splicer.reconnected();
      if (!res.destroyed) await sleep(Math.min(3_000, 200 + failures++ * 500));
    }
    current?.close();
    if (!res.destroyed) res.end();
  }

  private async write(res: http.ServerResponse, data: Uint8Array): Promise<void> {
    if (res.destroyed) throw new Error('o player fechou a conexão');
    if (res.write(data)) return;
    const gone = new AbortController();
    const leave = (): void => gone.abort();
    res.once('close', leave);
    try {
      await once(res, 'drain', { signal: gone.signal });
    } finally {
      res.off('close', leave);
    }
  }
}
