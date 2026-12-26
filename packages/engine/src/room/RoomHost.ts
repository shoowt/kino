import type { PlayRequest } from '@kino/shared';
import type { DhtServer, default as HyperDHT, NoiseSocket } from 'hyperdht';
import { isLocalLink, LinkError, parseLink, type LinkResolver } from '../links/LinkResolver.js';
import { MAX_QUEUE } from '../links/PlayQueue.js';
import type { Player } from '../player/Player.js';
import type { PlaybackService } from '../playback/PlaybackService.js';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { createLogger, errorMessage } from '../util/logger.js';
import { deriveRoomSecrets, formatRoomCode, generateRoomCode, verifyRoomProof } from './code.js';
import { LocalPlayer } from './LocalPlayer.js';
import {
  cleanName,
  parseGuestMessage,
  parsePlayRequest,
  ROOM_PROTOCOL_VERSION,
  RoomError,
  type GuestMessage,
  type HostMessage,
  type Readiness,
  type RoomActivity,
  type RoomEvents,
  type RoomShare,
  type RoomView,
} from './protocol.js';
import { RoomConnection } from './RoomConnection.js';

const log = createLogger('room');

const MAX_GUESTS = 10;
const HELLO_TIMEOUT_MS = 10_000;
const SYNC_INTERVAL_MS = 2_000;
/** Links de um mesmo convidado sendo verificados ao mesmo tempo. */
const MAX_PENDING_LINKS = 3;
const HOST_ID = 'h';

export interface RoomHostOptions {
  player: Player;
  playback: PlaybackService;
  links: LinkResolver;
  name: string;
  avatar: string | null;
  bootstrap: string[] | null;
}

interface Guest {
  key: string;
  id: string;
  name: string;
  avatar: string | null;
  connection: RoomConnection;
  status: Readiness;
  /** A sala não espera por ele: chegou no meio ou alguém mandou seguir. */
  skipped: boolean;
  lastControl: number;
  pendingLinks: number;
}

/**
 * Lado do anfitrião: escolhe o conteúdo e é a referência de posição e pausa.
 * Qualquer participante pode pausar, continuar ou pular; o anfitrião aplica e repassa a todos.
 */
export class RoomHost extends TypedEmitter<RoomEvents> {
  readonly role = 'host';
  private readonly guests = new Map<string, Guest>();
  private readonly pendingConnections = new Set<RoomConnection>();
  private readonly local: LocalPlayer;
  private readonly unsubscribers: Array<() => void>;
  private readonly timer: NodeJS.Timeout;
  private name: string;
  private avatar: string | null;

  private request: PlayRequest | null = null;
  private mediaId = 0;
  private wantsPaused = false;
  private closed = false;
  private server: DhtServer | null = null;
  private share: RoomShare | null = null;
  private lastGuestId = 0;

  private constructor(
    private readonly options: RoomHostOptions,
    private readonly rawCode: string,
    private readonly authKey: Buffer,
    private readonly dht: HyperDHT,
  ) {
    super();
    this.name = cleanName(options.name);
    this.avatar = options.avatar;
    this.local = new LocalPlayer(options.player);
    this.wantsPaused = this.local.paused;
    this.request = options.playback.current;
    this.unsubscribers = [
      options.playback.on('request', (request) => this.onRequest(request)),
      options.playback.queue.on('change', () => {
        this.broadcast({ t: 'queue', items: [...options.playback.queue.items] });
        this.emit('queue');
      }),
      options.playback.queue.on('added', (items) => {
        const title = items.length === 1 ? items[0]!.title : `${items.length} vídeos`;
        this.activity({ kind: 'queue', name: items[0]!.by, position: null, title });
      }),
      this.local.on('userPause', (paused) => this.setPausedBy(this.name, paused)),
      this.local.on('userSeek', (position) => {
        this.activity({ kind: 'seek', name: this.name, position });
        this.syncAll(position);
      }),
      this.local.on('readiness', () => this.evaluate(true)),
    ];
    this.timer = setInterval(() => this.syncAll(), SYNC_INTERVAL_MS);
  }

  static async create(options: RoomHostOptions): Promise<RoomHost> {
    const code = generateRoomCode();
    const { seed, authKey } = await deriveRoomSecrets(code);
    // Carregado sob demanda: só as salas usam a rede.
    const { default: DHT } = await import('hyperdht');
    const dht = new DHT(options.bootstrap ? { bootstrap: options.bootstrap } : {});
    const room = new RoomHost(options, code, authKey, dht);
    try {
      room.server = dht.createServer((socket) => room.onConnection(socket));
      await room.server.listen(DHT.keyPair(seed));
    } catch (err) {
      await room.close();
      throw new RoomError(`Não foi possível abrir a sala. Verifique a internet. (${errorMessage(err)})`);
    }
    log.info('Sala aberta.');
    return room;
  }

  /** Nome do anfitrião na sala. */
  get hostName(): string {
    return this.name;
  }

  /** Troca o nome e a foto de quem criou a sala, para todos. */
  setProfile(name: string, avatar: string | null): void {
    const wanted = cleanName(name);
    const taken = new Set([...this.guests.values()].map((g) => g.name));
    this.name = wanted;
    for (let n = 2; taken.has(this.name); n++) this.name = `${wanted} ${n}`;
    this.avatar = avatar;
    this.evaluate(true);
  }

  get code(): string {
    return formatRoomCode(this.rawCode);
  }

  get view(): RoomView {
    return {
      code: this.code,
      role: 'host',
      people: [
        { id: HOST_ID, name: this.name, avatar: this.avatar, isHost: true, status: this.local.readiness },
        ...[...this.guests.values()].map((g) => ({ id: g.id, name: g.name, avatar: g.avatar, isHost: false, status: g.status })),
      ],
      waitingFor: this.waiting().map((g) => g.name),
      connected: true,
      selfId: HOST_ID,
      share: this.share,
      canShare: true,
    };
  }

  /** Transmite a tela para a sala. A imagem vai por fora; aqui só fica combinado quem transmite. */
  async startShare(title: string): Promise<void> {
    if (this.share && this.share.by !== HOST_ID) throw new RoomError('Outra pessoa já está transmitindo.');
    await this.beginShare(HOST_ID, this.name, title);
  }

  stopShare(): void {
    if (this.share?.by === HOST_ID) this.setShare(null);
  }

  signal(to: string, data: string): void {
    const guest = [...this.guests.values()].find((g) => g.id === to);
    if (guest) this.send(guest, { t: 'signal', from: HOST_ID, data });
  }

  private async beginShare(by: string, name: string, title: string): Promise<void> {
    this.setShare({ by, title });
    this.activity({ kind: 'share', name, position: null, title });
    // A transmissão toma o lugar do que estava passando.
    if (this.request) await this.options.playback.stop();
  }

  private setShare(share: RoomShare | null): void {
    if (!share && !this.share) return;
    this.share = share;
    this.broadcast({ t: 'share', share });
    this.emit('change', this.view);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const off of this.unsubscribers) off();
    this.local.dispose();
    this.options.playback.startPaused = false;
    // Se a sala estava segurando o vídeo para esperar alguém, solta.
    if (this.request && !this.wantsPaused && this.options.player.isRunning) {
      await this.options.player.execute({ type: 'play' }).catch(() => undefined);
    }
    for (const guest of this.guests.values()) {
      this.send(guest, { t: 'bye' });
      guest.connection.end();
    }
    for (const connection of this.pendingConnections) connection.destroy();
    if (this.guests.size > 0) await new Promise((r) => setTimeout(r, 300));
    this.guests.clear();
    await destroyDht(this.dht);
    this.emit('closed', null);
    log.info('Sala fechada.');
  }

  private onConnection(socket: NoiseSocket): void {
    const connection = new RoomConnection(socket);
    if (this.closed || this.pendingConnections.size >= MAX_GUESTS * 2) {
      connection.destroy();
      return;
    }
    this.pendingConnections.add(connection);
    const helloTimer = setTimeout(() => connection.destroy(), HELLO_TIMEOUT_MS);
    let guest: Guest | null = null;

    connection.on('message', (raw) => {
      const message = parseGuestMessage(raw);
      if (guest) {
        if (message) this.onGuestMessage(guest, message);
        return;
      }
      if (message?.t !== 'hello' || !verifyRoomProof(this.authKey, socket.handshakeHash, message.proof)) {
        connection.destroy();
        return;
      }
      clearTimeout(helloTimer);
      this.pendingConnections.delete(connection);
      const key = socket.remotePublicKey.toString('hex');
      const refused = message.version !== ROOM_PROTOCOL_VERSION ? 'version' : this.guests.size >= MAX_GUESTS && !this.guests.has(key) ? 'full' : null;
      if (refused) {
        connection.send({ t: 'refused', reason: refused } satisfies HostMessage);
        connection.end();
        return;
      }
      guest = this.admit(key, message.name, message.avatar ?? null, connection);
    });
    connection.on('close', () => {
      clearTimeout(helloTimer);
      this.pendingConnections.delete(connection);
      if (!guest || this.guests.get(guest.key) !== guest) return;
      this.guests.delete(guest.key);
      if (this.share?.by === guest.id) this.setShare(null);
      this.updateStartPaused();
      this.activity({ kind: 'leave', name: guest.name, position: null });
      this.evaluate(true);
    });
  }

  private admit(key: string, name: string, avatar: string | null, connection: RoomConnection): Guest {
    const previous = this.guests.get(key);
    // Quem reconecta no meio de uma transmissão própria precisa recomeçar.
    if (previous && this.share?.by === previous.id) this.setShare(null);
    const guest: Guest = {
      key,
      id: previous?.id ?? `g${++this.lastGuestId}`,
      name: previous?.name ?? this.uniqueName(name),
      avatar,
      connection,
      status: this.request ? 'loading' : 'idle',
      skipped: true,
      lastControl: 0,
      pendingLinks: 0,
    };
    this.guests.set(key, guest);
    previous?.connection.destroy();
    this.updateStartPaused();
    this.send(guest, { t: 'welcome', links: true, id: guest.id });
    this.send(guest, { t: 'share', share: this.share });
    this.send(guest, { t: 'queue', items: [...this.options.playback.queue.items] });
    this.sendMedia(guest);
    if (!previous) this.activity({ kind: 'join', name: guest.name, position: null });
    this.evaluate(true);
    return guest;
  }

  private onGuestMessage(guest: Guest, message: GuestMessage): void {
    if (this.closed || this.guests.get(guest.key) !== guest) return;
    switch (message.t) {
      case 'ping':
        this.send(guest, { t: 'pong', at: message.at });
        return;
      case 'status':
        if (message.media !== this.mediaId || message.status === guest.status) return;
        guest.status = message.status;
        if (message.status === 'ready') guest.skipped = false;
        this.evaluate(true);
        return;
      case 'control':
        guest.lastControl = Math.max(guest.lastControl, message.id);
        if (message.next) this.playNext(guest.name);
        if (this.request && message.seek !== undefined && this.local.readiness !== 'loading') {
          this.local.seek(message.seek);
          this.activity({ kind: 'seek', name: guest.name, position: message.seek });
        }
        if (this.request && message.paused !== undefined) this.setPausedBy(guest.name, message.paused);
        else this.syncAll();
        return;
      case 'link':
        void this.addGuestLink(guest, message.url);
        return;
      case 'unlink':
        this.options.playback.queue.remove(message.id);
        return;
      case 'profile':
        guest.name = this.uniqueName(message.name, guest);
        guest.avatar = message.avatar;
        this.evaluate(true);
        return;
      case 'share':
        if (message.title === null) {
          if (this.share?.by === guest.id) this.setShare(null);
        } else if (this.share && this.share.by !== guest.id) this.send(guest, { t: 'share', share: this.share });
        else void this.beginShare(guest.id, guest.name, message.title).catch((err: unknown) => log.warn(`Transmissão: ${errorMessage(err)}`));
        return;
      case 'signal': {
        // Só entre quem transmite e quem assiste.
        if (!this.share || (this.share.by !== guest.id && this.share.by !== message.to)) return;
        if (message.to === HOST_ID) this.emit('signal', { from: guest.id, data: message.data });
        else {
          const target = [...this.guests.values()].find((g) => g.id === message.to);
          if (target) this.send(target, { t: 'signal', from: guest.id, data: message.data });
        }
        return;
      }
      case 'hello':
        return;
    }
  }

  private async addGuestLink(guest: Guest, link: string): Promise<void> {
    const { queue } = this.options.playback;
    try {
      const url = parseLink(link);
      if (isLocalLink(url)) throw new LinkError('Esse endereço só abre na rede de quem enviou.');
      if (guest.pendingLinks >= MAX_PENDING_LINKS) throw new LinkError('Espere os links anteriores entrarem na fila.');
      guest.pendingLinks += 1;
      try {
        const links = await this.options.links.resolve(url);
        if (this.closed) return;
        if (queue.add(links, guest.name).length === 0) throw new LinkError(`A fila está cheia (${MAX_QUEUE} vídeos).`);
      } finally {
        guest.pendingLinks -= 1;
      }
    } catch (err) {
      const reason = err instanceof LinkError ? err.message : 'Não foi possível abrir esse link.';
      if (!(err instanceof LinkError)) log.warn(`Link de convidado: ${errorMessage(err)}`);
      this.send(guest, { t: 'linkFailed', reason });
    }
  }

  private playNext(name: string): void {
    if (!this.options.playback.hasNext()) return;
    this.activity({ kind: 'next', name, position: null });
    this.options.playback.playNext().catch((err: unknown) => log.warn(`Próximo episódio: ${errorMessage(err)}`));
  }

  private onRequest(request: PlayRequest | null): void {
    if (!request && !this.request) return;
    if (request) this.setShare(null);
    this.request = request;
    this.mediaId += 1;
    this.wantsPaused = false;
    if (request) this.local.reset(this.options.playback.startPaused);
    for (const guest of this.guests.values()) {
      guest.status = request ? 'loading' : 'idle';
      guest.skipped = false;
      this.sendMedia(guest);
    }
    this.emit('media', request);
    this.evaluate(true);
  }

  private setPausedBy(name: string, paused: boolean): void {
    const waiting = this.waiting();
    // Dar play enquanto a sala espera alguém significa "começar sem ele".
    if (!paused) for (const guest of waiting) guest.skipped = true;
    if (this.wantsPaused !== paused || waiting.length > 0) {
      this.activity({ kind: paused ? 'pause' : 'play', name, position: this.local.position });
    }
    this.wantsPaused = paused;
    this.evaluate(true);
  }

  private waiting(): Guest[] {
    if (!this.request) return [];
    return [...this.guests.values()].filter((g) => !g.skipped && (g.status === 'loading' || g.status === 'buffering'));
  }

  /** Decide se o vídeo roda e avisa os participantes. */
  private evaluate(notify = false): void {
    if (this.closed) return;
    if (this.request && this.local.readiness !== 'loading' && !this.local.ended) {
      this.local.setPaused(this.wantsPaused || this.waiting().length > 0);
    }
    this.syncAll();
    if (!notify) return;
    const { people, waitingFor } = this.view;
    this.broadcast({ t: 'people', people, waitingFor });
    this.emit('change', this.view);
  }

  private syncAll(position?: number): void {
    if (!this.request || this.closed) return;
    const ready = this.local.readiness === 'ready';
    const paused = this.wantsPaused || !ready || this.waiting().length > 0;
    const current = position ?? (this.local.readiness === 'loading' ? (this.request.startTime ?? 0) : this.local.position);
    for (const guest of this.guests.values()) {
      this.send(guest, { t: 'sync', media: this.mediaId, paused, position: current, speed: this.local.speed, ack: guest.lastControl });
    }
  }

  private sendMedia(guest: Guest): void {
    let request: PlayRequest | null = null;
    if (this.request) {
      const loading = this.local.readiness === 'loading';
      const title = this.request.title ?? (loading ? undefined : this.options.player.getState().media?.title);
      // O mesmo filtro do recebimento: segue só o que o convidado precisa para abrir a fonte.
      request = parsePlayRequest({ ...this.request, title, startTime: loading ? this.request.startTime : this.local.position });
    }
    this.send(guest, { t: 'media', media: this.mediaId, request });
  }

  /** Com alguém na sala, os vídeos abrem pausados para todos começarem juntos. */
  private updateStartPaused(): void {
    this.options.playback.startPaused = this.guests.size > 0;
  }

  private uniqueName(name: string, except?: Guest): string {
    const taken = new Set([this.name, ...[...this.guests.values()].filter((g) => g !== except).map((g) => g.name)]);
    let candidate = name;
    for (let n = 2; taken.has(candidate); n++) candidate = `${name} ${n}`;
    return candidate;
  }

  private activity(activity: RoomActivity): void {
    this.broadcast({ t: 'activity', activity });
    this.emit('activity', activity);
  }

  private broadcast(message: HostMessage): void {
    for (const guest of this.guests.values()) this.send(guest, message);
  }

  private send(guest: Guest, message: HostMessage): void {
    guest.connection.send(message);
  }
}

/** Encerra a rede sem deixar o app preso caso um nó não responda. */
export async function destroyDht(dht: HyperDHT): Promise<void> {
  await Promise.race([dht.destroy().catch(() => undefined), new Promise((r) => setTimeout(r, 1_500))]);
}
