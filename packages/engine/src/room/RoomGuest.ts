import type { PlayRequest } from '@kino/shared';
import type { default as HyperDHT, NoiseSocket } from 'hyperdht';
import type { QueueItem } from '../links/PlayQueue.js';
import type { Player } from '../player/Player.js';
import type { PlaybackService } from '../playback/PlaybackService.js';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { createLogger, errorMessage } from '../util/logger.js';
import { deriveRoomSecrets, formatRoomCode, normalizeRoomCode, roomProof } from './code.js';
import { LocalPlayer } from './LocalPlayer.js';
import {
  cleanName,
  parseHostMessage,
  ROOM_PROTOCOL_VERSION,
  RoomError,
  type GuestMessage,
  type HostMessage,
  type RoomEvents,
  type RoomPerson,
  type RoomShare,
  type RoomView,
  type SyncMessage,
} from './protocol.js';
import { RoomConnection } from './RoomConnection.js';
import { destroyDht } from './RoomHost.js';

const log = createLogger('room');

const CONNECT_TIMEOUT_MS = 25_000;
const RECONNECT_WINDOW_MS = 60_000;
const PING_INTERVAL_MS = 2_000;
const ALIGN_INTERVAL_MS = 500;
/** Acima disto (s) pula para a posição da sala; abaixo, ajusta a velocidade aos poucos. */
const SEEK_DRIFT = 2;
const SPEED_DRIFT = 0.25;
const ALIGNED_DRIFT = 0.08;
const SPEED_NUDGE = 0.05;
const SEEK_COOLDOWN_MS = 5_000;

export interface RoomGuestOptions {
  player: Player;
  playback: PlaybackService;
  code: string;
  name: string;
  avatar: string | null;
  bootstrap: string[] | null;
}

/** A sala recusou a entrada: não adianta tentar de novo. */
class RefusedError extends RoomError {}

function connectError(code: string | undefined): RoomError {
  if (code === 'PEER_NOT_FOUND') {
    return new RoomError('Sala não encontrada. Confira o código e se quem criou a sala ainda está com o KINO aberto.');
  }
  return new RoomError('Não foi possível conectar à sala. A rede de um dos lados pode estar bloqueando conexões diretas.');
}

/** Lado do convidado: abre o que o anfitrião escolhe e acompanha a posição dele. */
export class RoomGuest extends TypedEmitter<RoomEvents> {
  readonly role = 'guest';
  /** Conteúdo atual da sala. */
  media: PlayRequest | null = null;
  /** Fila de links da sala. */
  queue: readonly QueueItem[] = [];
  private hostHasLinks = false;

  private readonly local: LocalPlayer;
  private readonly timers: NodeJS.Timeout[];
  private readonly unsubscribers: Array<() => void>;

  private profile: { name: string; avatar: string | null };
  private connection: RoomConnection | null = null;
  private people: RoomPerson[] = [];
  private waitingFor: string[] = [];
  private selfId = '';
  private share: RoomShare | null = null;
  private mediaId = -1;
  private sync: { message: SyncMessage; receivedAt: number } | null = null;
  private lastControl = 0;
  private roundTripMs = 0;
  private lastSeekAt = Number.NEGATIVE_INFINITY;
  private closed = false;

  private constructor(
    private readonly options: RoomGuestOptions,
    private readonly rawCode: string,
    private readonly authKey: Buffer,
    private readonly dht: HyperDHT,
    private readonly hostKey: Buffer,
  ) {
    super();
    this.profile = { name: cleanName(options.name), avatar: options.avatar };
    this.local = new LocalPlayer(options.player);
    this.unsubscribers = [
      this.local.on('userPause', (paused) => this.control({ paused })),
      this.local.on('userSeek', (seek) => this.control({ seek })),
      this.local.on('readiness', () => {
        this.sendStatus();
        this.align();
      }),
    ];
    this.timers = [
      setInterval(() => this.send({ t: 'ping', at: Math.round(performance.now()) }), PING_INTERVAL_MS),
      setInterval(() => this.align(), ALIGN_INTERVAL_MS),
    ];
  }

  static async join(options: RoomGuestOptions): Promise<RoomGuest> {
    const code = normalizeRoomCode(options.code);
    if (!code) throw new RoomError('Código inválido. Ele tem 10 letras e números, como ABCDE-23456.');
    const { seed, authKey } = await deriveRoomSecrets(code);
    const { default: DHT } = await import('hyperdht');
    const dht = new DHT(options.bootstrap ? { bootstrap: options.bootstrap } : {});
    const room = new RoomGuest(options, code, authKey, dht, DHT.keyPair(seed).publicKey);
    try {
      await room.connect();
    } catch (err) {
      await room.close();
      throw err;
    }
    // Daqui em diante os vídeos abrem pausados e só andam junto com a sala.
    options.playback.startPaused = true;
    return room;
  }

  get code(): string {
    return formatRoomCode(this.rawCode);
  }

  get view(): RoomView {
    return { code: this.code, role: 'guest', people: this.people, waitingFor: this.waitingFor, connected: this.connection !== null, selfId: this.selfId, share: this.share, canShare: this.selfId !== '' };
  }

  /** Troca o nome e a foto deste convidado, para todos. */
  setProfile(name: string, avatar: string | null): void {
    this.profile = { name: cleanName(name), avatar };
    this.send({ t: 'profile', ...this.profile });
  }

  /** Pede ao anfitrião o próximo episódio. */
  next(): void {
    this.control({ next: true });
  }

  /** Pede ao anfitrião para pôr um link na fila. A resposta vem por `activity` ou `linkFailed`. */
  addLink(url: string): void {
    if (!this.connection) throw new RoomError('Sem conexão com a sala agora.');
    if (!this.hostHasLinks) throw new RoomError('Quem criou a sala precisa atualizar o KINO para usar links.');
    this.send({ t: 'link', url });
  }

  /** Pede para transmitir a tela; vale quando `view.share` passar a apontar para esta pessoa. */
  startShare(title: string): Promise<void> {
    if (!this.connection) throw new RoomError('Sem conexão com a sala agora.');
    if (!this.selfId) throw new RoomError('Quem criou a sala precisa atualizar o KINO para você compartilhar a tela.');
    this.send({ t: 'share', title });
    return Promise.resolve();
  }

  stopShare(): void {
    this.send({ t: 'share', title: null });
  }

  signal(to: string, data: string): void {
    this.send({ t: 'signal', to, data });
  }

  removeLink(id: string): void {
    this.send({ t: 'unlink', id });
  }

  /** Reabre o conteúdo da sala depois de fechar o player ou de uma falha. */
  reopen(): void {
    if (!this.media) return;
    const target = this.sync ? this.target(this.sync) : this.media.startTime;
    this.open({ ...this.media, startTime: target });
  }

  async close(): Promise<void> {
    await this.shutdown(null);
  }

  private async shutdown(reason: string | null): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const timer of this.timers) clearInterval(timer);
    for (const off of this.unsubscribers) off();
    this.local.dispose();
    this.options.playback.startPaused = false;
    if (this.media) {
      this.media = null;
      await this.options.playback.stop().catch(() => undefined);
      if (this.options.player.isRunning) await this.options.player.execute({ type: 'setSpeed', speed: 1 }).catch(() => undefined);
    }
    const connection = this.connection;
    this.connection = null;
    if (connection) {
      connection.end();
      await new Promise((r) => setTimeout(r, 200));
    }
    await destroyDht(this.dht);
    this.emit('closed', reason);
  }

  /** Conecta, prova que conhece o código e espera o anfitrião aceitar. */
  private connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      let socket: NoiseSocket;
      try {
        socket = this.dht.connect(this.hostKey);
      } catch (err) {
        reject(new RoomError(errorMessage(err)));
        return;
      }
      const connection = new RoomConnection(socket);
      let welcomed = false;
      let code: string | undefined;
      const timer = setTimeout(() => connection.destroy(), CONNECT_TIMEOUT_MS);

      socket.on('error', (err: NodeJS.ErrnoException) => {
        code = err.code;
      });
      socket.on('open', () => {
        const hello: GuestMessage = {
          t: 'hello',
          version: ROOM_PROTOCOL_VERSION,
          ...this.profile,
          proof: roomProof(this.authKey, socket.handshakeHash),
        };
        connection.send(hello);
      });
      connection.on('message', (raw) => {
        const message = parseHostMessage(raw);
        if (!message || this.closed) return;
        if (welcomed) {
          this.onMessage(message);
          return;
        }
        if (message.t === 'refused') {
          clearTimeout(timer);
          reject(
            new RefusedError(message.reason === 'full' ? 'A sala está cheia.' : 'As versões do KINO são diferentes. Atualizem os dois lados.'),
          );
          connection.destroy();
        } else if (message.t === 'welcome') {
          welcomed = true;
          this.hostHasLinks = message.links;
          this.selfId = message.id;
          clearTimeout(timer);
          this.connection = connection;
          this.lastControl = 0;
          this.sync = null;
          resolve();
        }
      });
      connection.on('close', () => {
        clearTimeout(timer);
        if (!welcomed) reject(connectError(code));
        else if (this.connection === connection && !this.closed) {
          this.connection = null;
          this.emit('change', this.view);
          void this.reconnect();
        }
      });
    });
  }

  private async reconnect(): Promise<void> {
    log.warn('Conexão com a sala perdida; tentando reconectar.');
    const deadline = Date.now() + RECONNECT_WINDOW_MS;
    while (!this.closed && Date.now() < deadline) {
      try {
        await this.connect();
        this.emit('change', this.view);
        return;
      } catch (err) {
        if (err instanceof RefusedError) break;
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
    await this.shutdown('A conexão com a sala caiu.');
  }

  private onMessage(message: HostMessage): void {
    switch (message.t) {
      case 'pong': {
        const sample = Math.max(0, performance.now() - message.at);
        this.roundTripMs = this.roundTripMs === 0 ? sample : this.roundTripMs * 0.7 + sample * 0.3;
        return;
      }
      case 'people':
        this.people = message.people;
        this.waitingFor = message.waitingFor;
        this.emit('change', this.view);
        return;
      case 'media':
        this.onMedia(message.media, message.request);
        return;
      case 'sync':
        if (message.media !== this.mediaId) return;
        // A sala pulou de posição: acompanha na hora, sem esperar o intervalo entre correções.
        if (this.sync && Math.abs(message.position - this.target(this.sync)) > SEEK_DRIFT) this.lastSeekAt = Number.NEGATIVE_INFINITY;
        this.sync = { message, receivedAt: performance.now() };
        this.align();
        return;
      case 'activity':
        this.emit('activity', message.activity);
        return;
      case 'queue':
        this.queue = message.items;
        this.emit('queue');
        return;
      case 'linkFailed':
        this.emit('linkFailed', message.reason);
        return;
      case 'share':
        this.share = message.share;
        this.emit('change', this.view);
        return;
      case 'signal':
        this.emit('signal', { from: message.from, data: message.data });
        return;
      case 'bye':
        void this.shutdown('Quem criou a sala encerrou a sessão.');
        return;
      case 'welcome':
      case 'refused':
        return;
    }
  }

  private onMedia(id: number, request: PlayRequest | null): void {
    // Reconexão no meio do mesmo conteúdo: segue tocando.
    if (id === this.mediaId && request && this.media) {
      this.sendStatus();
      return;
    }
    this.mediaId = id;
    this.sync = null;
    this.media = request;
    this.emit('media', request);
    if (request) this.open(request);
    else if (this.options.playback.current) this.options.playback.stop().catch(() => undefined);
  }

  private open(request: PlayRequest): void {
    // Adia para a interface assinar os eventos do player antes de a abertura começar.
    setImmediate(() => {
      if (this.closed || !this.media) return;
      this.options.playback.play(request).catch(() => this.sendStatus());
      this.local.reset(true);
      this.sendStatus();
    });
  }

  private sendStatus(): void {
    if (this.media) this.send({ t: 'status', media: this.mediaId, status: this.local.readiness });
  }

  private control(action: { paused?: boolean; seek?: number; next?: boolean }): void {
    if (!this.connection || !this.media) return;
    this.lastControl += 1;
    this.send({ t: 'control', id: this.lastControl, ...action });
  }

  private target({ message, receivedAt }: { message: SyncMessage; receivedAt: number }): number {
    if (message.paused) return message.position;
    const elapsed = performance.now() - receivedAt + this.roundTripMs / 2;
    return message.position + (elapsed / 1_000) * message.speed;
  }

  /** Aproxima o player local da posição e do estado do anfitrião. */
  private align(): void {
    const sync = this.sync;
    // Sem conexão não há referência; com um comando ainda não confirmado, a referência está velha.
    if (!sync || !this.connection || sync.message.ack < this.lastControl) return;
    if (this.local.readiness !== 'ready' || this.local.seeking) return;

    const { paused, speed } = sync.message;
    if (this.local.live) {
      if (!this.local.ended) this.local.setPaused(paused);
      return;
    }
    const target = this.target(sync);
    const drift = this.local.position - target;
    const now = performance.now();

    // Já acabou aqui: só volta se a sala voltou para um trecho anterior.
    if (this.local.ended && drift < SEEK_DRIFT) return;

    if (paused) {
      this.local.setPaused(true);
      this.local.setSpeed(speed);
      if (Math.abs(drift) > 0.5 && now - this.lastSeekAt > 1_000) this.seek(target, now);
      return;
    }

    if (Math.abs(drift) > SEEK_DRIFT) {
      if (now - this.lastSeekAt > SEEK_COOLDOWN_MS) this.seek(target, now);
      this.local.setSpeed(speed);
    } else if (Math.abs(drift) > SPEED_DRIFT) {
      this.local.setSpeed(speed * (drift > 0 ? 1 - SPEED_NUDGE : 1 + SPEED_NUDGE));
    } else if (Math.abs(drift) < ALIGNED_DRIFT) {
      this.local.setSpeed(speed);
    }
    this.local.setPaused(false);
  }

  private seek(target: number, now: number): void {
    this.lastSeekAt = now;
    this.local.seek(target);
  }

  private send(message: GuestMessage): void {
    this.connection?.send(message);
  }
}
