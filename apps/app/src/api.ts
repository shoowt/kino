import type { FriendInvite, QueueItem, RoomView } from '@kino/engine';
import type { PlaybackPhase, PlayerCommand, PlayerStatus } from '@kino/shared';

/** Contrato entre a interface e o processo principal. A interface não acessa o motor diretamente. */

export interface TitleCard {
  id: string;
  type: string;
  name: string;
  poster: string | null;
  /** A imagem não é um cartaz em pé: aparece inteira, sem corte. */
  logo: boolean;
  background: string | null;
  text: string;
  year: string;
  rating: string | null;
  genres: string[];
}

export interface Episode {
  id: string;
  number: number | null;
  name: string;
  image: string | null;
  /** Data de estreia, se ainda não saiu. */
  upcoming: string | null;
}

export interface Season {
  number: number;
  episodes: Episode[];
}

export interface TitlePage extends TitleCard {
  runtime: string | null;
  cast: string[];
  director: string[];
  /** Vídeo a tocar quando não há episódios. */
  videoId: string;
  seasons: Season[];
}

export interface CatalogList {
  key: string;
  name: string;
  /** Opções do filtro: gêneros ou, em lançamentos, anos. */
  options: string[];
  filter: 'genre' | 'year';
  /** O catálogo não abre sem uma opção. */
  required: boolean;
  paged: boolean;
}

export interface Source {
  id: string;
  quality: string;
  size: string;
  speed: string;
  details: string;
  addon: string;
  playable: boolean;
}

export interface Sources {
  list: Source[];
  errors: string[];
}

export interface AddonView {
  url: string;
  name: string;
  version: string;
  description: string;
  logo: string | null;
  provides: string[];
  fixed: boolean;
}

export interface FriendView {
  key: string;
  name: string;
  avatar: string | null;
  /** Final do código, para conferir quem é. */
  tail: string;
  status: 'friend' | 'sent' | 'received';
  online: boolean;
  calling: boolean;
}

/** O que está na tela do player. */
export interface Stage {
  title: string;
  subtitle: string | null;
  art: string | null;
  source: string | null;
  inPage: boolean;
  phase: PlaybackPhase;
  message: string | null;
}

/** Uma tela ou janela que pode ser transmitida. */
export interface ShareSource {
  id: string;
  kind: 'screen' | 'window';
  name: string;
  image: string | null;
  icon: string | null;
}

/** Um programa que está usando o som do computador. */
export interface SoundApp {
  key: string;
  name: string;
  icon: string | null;
  /** Volume agora, de 0 a 1; `null` se o sistema não informa. */
  level: number | null;
  active: boolean;
  /** Não dá para separar este programa de outro que está desligado. */
  blocked: boolean;
}

export interface Sounds {
  apps: SoundApp[];
  error: string | null;
  ready: boolean;
}

/** Uma versão nova do KINO. */
export interface UpdateView {
  version: string;
  notes: string[];
  state: 'new' | 'working' | 'ready' | 'failed';
  /** De 0 a 1; `null` se não dá para medir. */
  progress: number | null;
  message: string | null;
}

export interface World {
  ready: boolean;
  room: (Pick<RoomView, 'code' | 'role' | 'people' | 'waitingFor' | 'connected' | 'selfId' | 'share' | 'canShare'> & { canReopen: boolean }) | null;
  queue: QueueItem[];
  stage: Stage | null;
  hasNext: boolean;
  friends: { name: string | null; avatar: string | null; visible: boolean; list: FriendView[]; invites: FriendInvite[] };
  suggestedName: string;
  fullscreen: boolean;
  device: 'computer' | 'android';
  update: UpdateView | null;
}

export interface Track {
  id: number;
  label: string;
}

export interface PlayerView {
  status: PlayerStatus;
  paused: boolean;
  position: number;
  duration: number | null;
  /** Canal ao vivo: no lugar do tempo aparece “AO VIVO”. */
  live: boolean;
  volume: number;
  muted: boolean;
  /** Segundos já baixados à frente. */
  ahead: number;
  audio: Track[];
  subtitles: Track[];
  audioId: number | null;
  subtitleId: number | null;
  /** Conexões e velocidade do torrent, quando é um. */
  network: { peers: number; speed: number } | null;
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
  /** Miniatura no rodapé: um clique volta ao player. */
  mini: boolean;
}

export interface Api {
  world(): World;
  types(): string[];
  lists(type: string): Promise<CatalogList[]>;
  catalog(type: string, key: string, option: string, skip: number): Promise<TitleCard[]>;
  search(query: string): Promise<TitleCard[]>;
  title(type: string, id: string): Promise<TitlePage>;
  sources(type: string, videoId: string): Promise<Sources>;
  image(url: string): Promise<Uint8Array>;

  play(title: { type: string; id: string; name: string }, videoId: string, sourceId: string): void;
  command(command: PlayerCommand): Promise<void>;
  next(): Promise<void>;
  stop(): Promise<void>;
  reopen(): void;
  fullscreen(on: boolean): void;
  /** Onde o vídeo aparece na janela; `null` esconde. */
  place(box: Box | null): void;
  openStage(): void;
  /** Mostra um aviso curto, também sobre o vídeo. */
  announce(text: string): void;
  /** Na TV, passa para o canal seguinte (1) ou anterior (-1). */
  zap(step: number): void;
  /** Traz o teclado para a janela principal; a camada sobre o vídeo não o recebe. */
  focus(): void;

  /** Põe um link na fila; se nada estiver tocando, ele começa. Retorna o aviso a mostrar, se houver. */
  addLink(url: string): Promise<string | null>;
  removeLink(id: string): void;
  playQueue(): Promise<void>;

  openRoom(name: string): Promise<void>;
  joinRoom(code: string, name: string): Promise<void>;
  leaveRoom(): Promise<void>;
  call(friend: string): Promise<void>;
  answer(friend: string, join: boolean): Promise<void>;

  shareSources(kind: ShareSource['kind']): Promise<ShareSource[]>;
  /** Define o que a próxima captura da interface vai receber. */
  pickSource(id: string): void;
  startShare(title: string): Promise<void>;
  stopShare(): void;
  signal(to: string, data: string): void;
  /** Liga ou desliga a lista de programas com som, que chega por `sounds`. */
  listenSounds(on: boolean): void;
  /** Só o som destes programas entra na transmissão. */
  chooseSounds(keys: string[]): void;

  /** Baixa e instala a versão nova; o andamento chega em `world.update`. */
  installUpdate(): Promise<void>;
  /** Fecha e abre de novo, já na versão instalada. */
  restart(): void;

  setName(name: string): Promise<void>;
  /** `avatar`: foto pequena embutida, `cor:<matiz>` ou `null` para a cor automática. */
  setProfile(name: string, avatar: string | null): Promise<void>;
  setVisible(visible: boolean): Promise<void>;
  friendCode(): Promise<string>;
  addFriend(code: string): Promise<string>;
  acceptFriend(key: string): void;
  removeFriend(key: string): void;

  addons(): AddonView[];
  installAddon(url: string): Promise<string>;
  removeAddon(url: string): Promise<void>;

  copy(text: string): void;
  frame(color: string, ink: string): void;
}

export interface Pushes {
  world: World;
  player: PlayerView;
  /** Aviso curto na tela. */
  notice: string;
  openStage: null;
  zap: number;
  sounds: Sounds;
  /** 10 ms do som escolhido. */
  sound: Uint8Array;
  signal: { from: string; data: string };
  addons: null;
}

export interface Bridge {
  call(method: string, args: unknown[]): Promise<{ value: unknown } | { error: string }>;
  on(listener: (name: string, data: unknown) => void): void;
}
