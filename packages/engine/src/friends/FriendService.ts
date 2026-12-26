import type { DhtServer, default as HyperDHT, KeyPair, NoiseSocket } from 'hyperdht';
import { formatRoomCode, normalizeRoomCode } from '../room/code.js';
import { cleanAvatar, cleanName } from '../room/protocol.js';
import { RoomConnection } from '../room/RoomConnection.js';
import { destroyDht } from '../room/RoomHost.js';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { createLogger, errorMessage } from '../util/logger.js';
import { formatFriendCode, parseFriendCode } from './code.js';
import { FriendStore, type FriendStatus } from './FriendStore.js';

const log = createLogger('friends');

const PROTOCOL_VERSION = 1;
const PING_INTERVAL_MS = 5_000;
/** Quem abre o KINO procura os amigos na hora; isto cobre falhas de rede e pedidos ainda não entregues. */
const RETRY_INTERVAL_MS = 60_000;
const REDIAL_DELAY_MS = 4_000;
const CONNECT_TIMEOUT_MS = 25_000;
const HELLO_TIMEOUT_MS = 10_000;
const MAX_CONNECTIONS = 128;
const MAX_CONNECTIONS_PER_PERSON = 4;
/** Pedidos sem resposta guardados; acima disso, novos desconhecidos são ignorados. */
const MAX_REQUESTS = 20;

export class FriendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FriendError';
  }
}

export interface Friend {
  key: string;
  /** `null` até a pessoa se conectar pela primeira vez. */
  name: string | null;
  /** Foto ou cor de perfil. */
  avatar: string | null;
  code: string;
  status: Exclude<FriendStatus, 'refused'>;
  online: boolean;
}

export interface FriendInvite {
  key: string;
  name: string;
  roomCode: string;
}

export type FriendEvents = {
  /** Mudou a lista, quem está online ou os convites. */
  change: [];
  invite: [FriendInvite];
  request: [Friend];
  /** Um amigo recusou o convite para a sala. */
  declined: [string];
};

type Message = { t: 'hello'; version: number; name: string; avatar?: string | null } | { t: 'invite'; code: string } | { t: 'uninvite' } | { t: 'decline' };

function parseMessage(raw: unknown): Message | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const message = raw as Record<string, unknown>;
  switch (message.t) {
    case 'hello':
      return typeof message.version === 'number' ? { t: 'hello', version: message.version, name: cleanName(message.name), avatar: cleanAvatar(message.avatar) } : null;
    case 'invite': {
      const code = typeof message.code === 'string' && message.code.length < 40 ? normalizeRoomCode(message.code) : null;
      return code ? { t: 'invite', code } : null;
    }
    case 'uninvite':
    case 'decline':
      return { t: message.t };
    default:
      return null;
  }
}

/**
 * Amigos sem servidor nem conta: cada usuário é um par de chaves, e o código de amigo é a chave pública.
 * A conexão prova a posse da chave, então ninguém se passa por outro. Enviar `hello` a alguém significa
 * "quero ser seu amigo": quando os dois enviam, são amigos.
 */
export class FriendService extends TypedEmitter<FriendEvents> {
  private readonly store: FriendStore;
  private keys: KeyPair | null = null;
  private dht: HyperDHT | null = null;
  private server: DhtServer | null = null;
  private starting: Promise<void> | null = null;
  private timers: NodeJS.Timeout[] = [];

  /** Todas as conexões abertas, inclusive as de quem ainda não se apresentou. */
  private readonly connections = new Set<RoomConnection>();
  /** Conexões de quem já se apresentou, por chave. */
  private readonly present = new Map<string, Set<RoomConnection>>();
  private readonly dialing = new Map<string, Promise<void>>();
  private readonly greeted = new WeakSet<RoomConnection>();

  private readonly received = new Map<string, string>();
  private readonly invited = new Map<string, string>();

  constructor(private readonly options: { dataDir: string; bootstrap: string[] | null }) {
    super();
    this.store = new FriendStore(options.dataDir);
  }

  /** Nome deste usuário, ou `null` se ele nunca usou os amigos. */
  get name(): string | null {
    return this.store.identity?.name ?? null;
  }

  get avatar(): string | null {
    return this.store.identity?.avatar ?? null;
  }

  get visible(): boolean {
    return this.store.identity?.visible ?? false;
  }

  get list(): Friend[] {
    const order: FriendStatus[] = ['received', 'friend', 'sent'];
    return this.store.people
      .flatMap((p): Friend[] =>
        p.status === 'refused'
          ? []
          : [
              {
                key: p.key,
                name: p.name,
                avatar: p.avatar,
                code: formatFriendCode(Buffer.from(p.key, 'hex')),
                status: p.status,
                online: p.status === 'friend' && this.present.has(p.key),
              },
            ],
      )
      .sort(
        (a, b) =>
          order.indexOf(a.status) - order.indexOf(b.status) ||
          Number(b.online) - Number(a.online) ||
          (a.name ?? '').localeCompare(b.name ?? ''),
      );
  }

  get invites(): FriendInvite[] {
    return [...this.received].map(([key, code]) => ({ key, name: this.nameOf(key), roomCode: formatRoomCode(code) }));
  }

  /** Código para passar a quem vai te adicionar. */
  async code(): Promise<string> {
    return formatFriendCode((await this.loadKeys()).publicKey);
  }

  setName(name: string): Promise<void> {
    return this.setProfile(name);
  }

  /** Sem `avatar`, a foto continua a mesma. */
  async setProfile(name: string, avatar?: string | null): Promise<void> {
    this.store.setProfile(name, avatar);
    for (const [key, connections] of this.present) {
      if (this.wants(key)) for (const connection of connections) this.sendHello(connection);
    }
    this.emit('change');
  }

  async setVisible(visible: boolean): Promise<void> {
    this.store.setVisible(visible);
    if (visible) await this.start();
    else await this.stop();
    this.emit('change');
  }

  /** Fica online e procura os amigos. Não faz nada se o usuário nunca usou os amigos ou está invisível. */
  start(): Promise<void> {
    if (!this.visible || this.dht) return this.starting ?? Promise.resolve();
    this.starting ??= this.open().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /** Espera a primeira busca pelos amigos terminar, até `timeoutMs`. */
  async settle(timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([this.start().then(() => Promise.all(this.dialing.values())), timeout]);
    clearTimeout(timer);
  }

  async stop(): Promise<void> {
    await this.starting?.catch(() => undefined);
    const dht = this.dht;
    if (!dht) return;
    this.dht = null;
    this.server = null;
    for (const timer of this.timers.splice(0)) clearInterval(timer);
    for (const connection of this.connections) connection.end();
    await destroyDht(dht);
    for (const connection of this.connections) connection.destroy();
    this.present.clear();
    this.received.clear();
    this.invited.clear();
  }

  /** Envia um pedido ou, se a pessoa já tinha pedido, aceita. Retorna se virou amigo na hora. */
  async add(input: string): Promise<{ key: string; accepted: boolean }> {
    const publicKey = parseFriendCode(input);
    if (!publicKey) throw new FriendError('Código de amigo inválido. Confira se copiou inteiro.');
    if (publicKey.equals((await this.loadKeys()).publicKey)) throw new FriendError('Esse é o seu próprio código.');
    const key = publicKey.toString('hex');
    this.store.reload();
    const status = this.store.get(key)?.status;
    if (status === 'friend') throw new FriendError(`${this.nameOf(key)} já está na sua lista.`);
    const accepted = status === 'received';
    this.store.set(key, accepted ? 'friend' : 'sent');
    this.greet(key);
    this.emit('change');
    return { key, accepted };
  }

  /** Espera o pedido chegar à outra pessoa. `false` se ela não está com o KINO aberto agora. */
  async delivered(key: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.present.has(key) || [...this.connections].some((c) => this.greeted.has(c) && this.keyOf(c) === key)) return true;
      if (!this.dialing.has(key)) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
    return false;
  }

  accept(key: string): void {
    if (this.store.get(key)?.status !== 'received') return;
    this.store.set(key, 'friend');
    this.greet(key);
    this.emit('change');
  }

  /** Recusa um pedido, cancela um enviado ou desfaz a amizade. A outra pessoa não é avisada. */
  remove(key: string): void {
    // Um pedido só enviado pode ser esquecido; nos outros casos a pessoa voltaria a aparecer sozinha.
    if (this.store.get(key)?.status === 'sent') this.store.delete(key);
    else this.store.set(key, 'refused');
    this.received.delete(key);
    this.invited.delete(key);
    for (const connection of [...this.connections]) if (this.keyOf(connection) === key) connection.destroy();
    this.emit('change');
  }

  /** Chama um amigo online para a sala. */
  invite(key: string, roomCode: string): void {
    const code = normalizeRoomCode(roomCode);
    if (!code || this.store.get(key)?.status !== 'friend' || !this.present.has(key)) {
      throw new FriendError(`${this.nameOf(key)} não está online agora.`);
    }
    this.invited.set(key, code);
    this.sendTo(key, { t: 'invite', code });
  }

  /** A sala fechou: os convites para ela deixam de valer. */
  cancelInvites(): void {
    for (const key of this.invited.keys()) this.sendTo(key, { t: 'uninvite' });
    this.invited.clear();
  }

  /** Tira o convite da lista; com `declined`, avisa quem convidou. */
  answerInvite(key: string, declined: boolean): void {
    if (!this.received.delete(key)) return;
    if (declined) this.sendTo(key, { t: 'decline' });
    this.emit('change');
  }

  private nameOf(key: string): string {
    return this.store.get(key)?.name ?? 'Seu amigo';
  }

  private keyOf(connection: RoomConnection): string | null {
    return connection.socket.remotePublicKey?.toString('hex') ?? null;
  }

  /** Este usuário quer a amizade: pediu ou aceitou. */
  private wants(key: string): boolean {
    const status = this.store.get(key)?.status;
    return status === 'friend' || status === 'sent';
  }

  private async loadKeys(): Promise<KeyPair> {
    if (this.keys) return this.keys;
    const seed = this.store.identity?.seed;
    if (!seed) throw new FriendError('Escolha seu apelido antes de usar os amigos.');
    const { default: DHT } = await import('hyperdht');
    this.keys = DHT.keyPair(Buffer.from(seed, 'hex'));
    return this.keys;
  }

  private async open(): Promise<void> {
    await this.loadKeys();
    const { default: DHT } = await import('hyperdht');
    this.dht = new DHT(this.options.bootstrap ? { bootstrap: this.options.bootstrap } : {});
    this.timers = [
      setInterval(() => {
        for (const connection of this.connections) connection.send({ t: 'ping' });
      }, PING_INTERVAL_MS),
      setInterval(() => {
        this.store.reload();
        void this.listen();
        this.dialAll();
      }, RETRY_INTERVAL_MS),
    ];
    this.dialAll();
    await this.listen();
  }

  private async listen(): Promise<void> {
    const { dht, keys } = this;
    if (!dht || !keys || this.server) return;
    const server = dht.createServer({ firewall: (key) => this.store.get(key.toString('hex'))?.status === 'refused' }, (socket) =>
      this.onIncoming(socket),
    );
    this.server = server;
    try {
      await server.listen(keys);
      log.info('Online para os amigos.');
    } catch (err) {
      log.warn(`Não foi possível ficar online para os amigos: ${errorMessage(err)}`);
      if (this.server === server) this.server = null;
    }
  }

  private dialAll(): void {
    for (const person of this.store.people) if (this.wants(person.key)) this.dial(person.key);
  }

  private dial(key: string): void {
    const { dht, keys } = this;
    if (!dht || !keys || this.present.has(key) || this.dialing.has(key)) return;
    // Um pedido já entregue mantém a conexão aberta, à espera da resposta.
    if ([...this.connections].some((c) => this.keyOf(c) === key)) return;
    let socket: NoiseSocket;
    try {
      socket = dht.connect(Buffer.from(key, 'hex'), { keyPair: keys });
    } catch (err) {
      log.debug(`Não foi possível procurar um amigo: ${errorMessage(err)}`);
      return;
    }
    const connection = this.track(socket);
    const attempt = new Promise<void>((resolve) => {
      const timer = setTimeout(() => connection.destroy(), CONNECT_TIMEOUT_MS);
      const done = (): void => {
        clearTimeout(timer);
        this.dialing.delete(key);
        resolve();
      };
      socket.on('open', () => {
        clearTimeout(timer);
        this.sendHello(connection);
        // A resposta de quem já é amigo vem logo; quem ainda não aceitou não responde.
        setTimeout(done, 1_500);
      });
      connection.on('message', () => {
        if (this.present.has(key)) done();
      });
      connection.on('close', done);
    });
    this.dialing.set(key, attempt);
  }

  private onIncoming(socket: NoiseSocket): void {
    const key = socket.remotePublicKey.toString('hex');
    const same = [...this.connections].filter((c) => this.keyOf(c) === key).length;
    if (!this.dht || this.connections.size >= MAX_CONNECTIONS || same >= MAX_CONNECTIONS_PER_PERSON) {
      socket.on('error', () => undefined);
      socket.destroy();
      return;
    }
    const connection = this.track(socket);
    const timer = setTimeout(() => {
      if (!this.present.get(key)?.has(connection)) connection.destroy();
    }, HELLO_TIMEOUT_MS);
    connection.on('close', () => clearTimeout(timer));
  }

  private track(socket: NoiseSocket): RoomConnection {
    const connection = new RoomConnection(socket);
    this.connections.add(connection);
    connection.on('message', (raw) => {
      const key = this.keyOf(connection);
      const message = parseMessage(raw);
      if (key && message && this.dht) this.onMessage(key, connection, message);
    });
    connection.on('close', () => {
      this.connections.delete(connection);
      const key = this.keyOf(connection);
      const open = key ? this.present.get(key) : undefined;
      if (!key || !open?.delete(connection) || open.size > 0) return;
      this.present.delete(key);
      this.received.delete(key);
      if (!this.dht) return;
      this.emit('change');
      if (this.wants(key)) setTimeout(() => this.dial(key), REDIAL_DELAY_MS).unref();
    });
    return connection;
  }

  private onMessage(key: string, connection: RoomConnection, message: Message): void {
    if (message.t === 'hello') {
      this.onHello(key, connection, message.name, message.avatar ?? null);
      return;
    }
    // Só amigos convidam, e só depois de se apresentar.
    if (this.store.get(key)?.status !== 'friend' || !this.present.get(key)?.has(connection)) return;
    if (message.t === 'invite') {
      if (this.received.get(key) === message.code) return;
      this.received.set(key, message.code);
      this.emit('change');
      this.emit('invite', { key, name: this.nameOf(key), roomCode: formatRoomCode(message.code) });
    } else if (message.t === 'uninvite') {
      if (this.received.delete(key)) this.emit('change');
    } else if (this.invited.delete(key)) {
      this.emit('declined', this.nameOf(key));
    }
  }

  private onHello(key: string, connection: RoomConnection, name: string, avatar: string | null): void {
    this.store.reload();
    const status = this.store.get(key)?.status;
    if (status === 'refused' || (!status && this.store.people.filter((p) => p.status === 'received').length >= MAX_REQUESTS)) {
      connection.destroy();
      return;
    }
    this.store.set(key, status === 'friend' || status === 'sent' ? 'friend' : 'received', name, avatar);
    const open = this.present.get(key) ?? new Set();
    this.present.set(key, open.add(connection));

    if (this.wants(key)) {
      if (!this.greeted.has(connection)) this.sendHello(connection);
      const code = this.invited.get(key);
      if (code) connection.send({ t: 'invite', code } satisfies Message);
    }
    this.emit('change');
    if (!status) {
      const friend = this.list.find((f) => f.key === key);
      if (friend) this.emit('request', friend);
    }
  }

  /** Apresenta-se a alguém: na conexão que já existe ou abrindo uma. */
  private greet(key: string): void {
    const open = this.present.get(key);
    if (open) for (const connection of open) this.sendHello(connection);
    else this.dial(key);
  }

  private sendHello(connection: RoomConnection): void {
    this.greeted.add(connection);
    connection.send({ t: 'hello', version: PROTOCOL_VERSION, name: this.name ?? '', avatar: this.avatar } satisfies Message);
  }

  private sendTo(key: string, message: Message): void {
    for (const connection of this.present.get(key) ?? []) connection.send(message);
  }
}
