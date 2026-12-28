import { findUpdate, KinoEngine, loadConfig, type Release, type RoomActivity, type RoomGuest, type RoomHost } from '@kino/engine';
import type { MetaDetail, PlayRequest, Stream, TorrentStats } from '@kino/shared';
import os from 'node:os';
import type { Api, PlayerView, Pushes, Stage, UpdateView, World } from '../api.js';
import type { Host, Sharing } from './host.js';
import { toAddon, toCard, toList, toPage, toSource, toTracks } from './views.js';

const PUSH_DELAY_MS = 30;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_TIMEOUT_MS = 10_000;
/** Um convite sem resposta deixa de aparecer como "chamando". */
const CALL_TIMEOUT_MS = 60_000;
const DELIVERY_TIMEOUT_MS = 12_000;
const MAX_SOURCES = 5_000;
const UPDATE_CHECK_MS = 6 * 60 * 60_000;

function systemName(): string {
  try {
    return os.userInfo().username;
  } catch {
    return 'Convidado';
  }
}

function clock(seconds: number | null): string {
  const total = Math.max(0, Math.floor(seconds ?? 0));
  const [h, m, s] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60];
  return `${h > 0 ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s).padStart(2, '0')}`;
}

function activityText({ kind, name, position, title }: RoomActivity): string {
  switch (kind) {
    case 'join':
      return `${name} entrou na sala`;
    case 'leave':
      return `${name} saiu da sala`;
    case 'pause':
      return `${name} pausou`;
    case 'play':
      return `${name} deu play`;
    case 'seek':
      return `${name} foi para ${clock(position)}`;
    case 'next':
      return `${name} pediu o próximo`;
    case 'queue':
      return `${name} pôs na fila: ${title ?? 'um link'}`;
    case 'share':
      return `${name} está transmitindo a tela`;
  }
}

/** O detalhe técnico do mpv fica no log; na tela, o que dá para fazer. */
function failureText(text: string | null): string | null {
  if (!text?.startsWith('mpv não conseguiu abrir')) return text;
  return text.includes('bloqueado') ? 'Este link não abriu. O site pode ter saído do ar ou bloqueado esta conexão.' : 'Nenhuma das fontes tentadas abriu. Tente mais tarde ou escolha outra na página do título.';
}

/** Liga o motor à interface: guarda o que está na tela e responde aos pedidos dela. */
export class Kino {
  readonly engine: KinoEngine;
  private ready = false;
  private starting: Promise<void> | null = null;
  private fullscreen = false;
  private stage: Stage | null = null;
  private torrent: TorrentStats | null = null;
  private pushTimer: NodeJS.Timeout | null = null;

  private readonly sources = new Map<string, { stream: Stream; addonId: string; quality: string; search: number }>();
  private nextSource = 1;
  private searches = 0;
  private readonly art = new Map<string, string>();
  private readonly calling = new Map<string, NodeJS.Timeout>();

  private release: Release | null = null;
  private update: Pick<UpdateView, 'state' | 'progress' | 'message'> = { state: 'new', progress: null, message: null };

  static dataDir(): string {
    return loadConfig().dataDir;
  }

  constructor(private readonly host: Host) {
    // Quem escolhe a tela cheia é a interface do KINO.
    this.engine = new KinoEngine({ mpvFullscreen: false, ...host.engine });
    this.listen();
  }

  start(): Promise<void> {
    this.starting ??= this.engine.start().then(() => {
      this.ready = true;
      this.changed();
      void this.engine.friends.start().catch(() => undefined);
      void this.checkUpdate();
      setInterval(() => void this.checkUpdate(), UPDATE_CHECK_MS).unref();
    });
    return this.starting;
  }

  setFullscreen(on: boolean): void {
    this.fullscreen = on;
    this.changed();
  }

  /* ---------- do motor para a interface ---------- */

  private push<K extends keyof Pushes>(name: K, data: Pushes[K]): void {
    this.host.push(name, data);
  }

  /** Junta mudanças próximas em um envio só. */
  private changed(): void {
    this.pushTimer ??= setTimeout(() => {
      this.pushTimer = null;
      this.push('world', this.world());
    }, PUSH_DELAY_MS);
  }

  private listen(): void {
    const { addons, friends, playback, player, torrents } = this.engine;
    addons.on('changed', () => this.push('addons', null));
    playback.queue.on('change', () => this.changed());
    friends.on('change', () => this.changed());
    friends.on('invite', () => {
      this.changed();
      if (!this.host.isFocused()) this.host.attention(`${friends.invites.at(-1)?.name ?? 'Um amigo'} chamou você para assistir junto`);
    });
    friends.on('request', (friend) => this.push('notice', `${friend.name ?? 'Alguém'} quer ser seu amigo`));
    friends.on('declined', (name) => {
      for (const friend of friends.list) if (friend.name === name) this.endCall(friend.key);
      this.push('notice', `${name} não pode agora`);
      this.changed();
    });

    playback.on('request', (request) => {
      this.torrent = null;
      if (request) this.stage = this.stageFor(request);
      // Depois de uma falha, a mensagem continua na tela.
      else if (this.stage?.phase !== 'failed') this.stage = null;
      this.showStage();
    });
    playback.on('status', ({ phase, message }) => {
      if (!this.stage) return;
      // O aviso de troca de fonte fica na tela até o vídeo abrir.
      const note = phase === 'failed' ? failureText(message) : phase === 'resolving' ? message : phase === 'started' ? null : this.stage.message;
      this.stage = { ...this.stage, phase, message: note };
      this.showStage();
    });
    torrents.on('stats', (stats) => {
      this.torrent = stats;
    });
    player.on('state', ({ media }) => {
      if (this.stage && media && (media.subtitle !== this.stage.subtitle || media.title !== this.stage.title)) {
        this.stage = { ...this.stage, title: media.title, subtitle: media.subtitle, art: media.background ?? this.stage.art };
        this.changed();
      }
      this.push('player', this.playerView());
    });
    player.on('opened', () => this.showStage());
    player.on('exited', () => this.showStage());
  }

  private stageFor(request: PlayRequest): Stage {
    return {
      title: request.title ?? request.stream.title ?? 'Vídeo',
      subtitle: null,
      art: this.art.get(request.metaId) ?? null,
      source: request.stream.name?.replace(/\s+/g, ' ') ?? null,
      inPage: Boolean(request.stream.ytId),
      phase: 'resolving',
      message: null,
    };
  }

  /** Mostra a janela do vídeo só quando há imagem; antes disso, a interface conta o andamento. */
  private showStage(): void {
    const { stage } = this;
    if (!stage || stage.phase === 'failed') this.host.setContent('none');
    else if (stage.inPage) this.host.setContent(this.engine.player.browserUrl ? 'page' : 'none');
    else this.host.setContent(stage.phase === 'started' || stage.phase === 'fetching-subtitles' ? 'mpv' : 'none');
    if (!stage && this.fullscreen) this.host.setFullscreen(false);
    this.changed();
  }

  private world(): World {
    const { engine } = this;
    const { friends, room, playback, player } = engine;
    const names = new Set(room?.view.people.map((p) => p.name));
    for (const friend of friends.list) if (friend.name && names.has(friend.name)) this.endCall(friend.key);
    return {
      ready: this.ready,
      room: room ? { ...room.view, canShare: room.view.canShare && this.host.sharing !== null, canReopen: room.role === 'guest' && room.media !== null && !this.stage } : null,
      queue: [...engine.queue],
      stage: this.stage,
      hasNext: room?.role === 'guest' ? engine.queue.length > 0 || player.getState().media?.hasNextVideo === true : playback.hasNext(),
      friends: {
        name: friends.name,
        avatar: friends.avatar,
        visible: friends.visible,
        list: friends.list.map((f) => ({
          key: f.key,
          name: f.name ?? `Código ${f.code.slice(-6)}`,
          avatar: f.avatar,
          tail: f.code.slice(-6),
          status: f.status as 'friend' | 'sent' | 'received',
          online: f.online,
          calling: this.calling.has(f.key),
        })),
        invites: friends.invites,
      },
      suggestedName: friends.name ?? this.host.userName ?? systemName(),
      fullscreen: this.fullscreen,
      device: this.host.device,
      update: this.release && { version: this.release.version, notes: this.release.notes, ...this.update },
    };
  }

  private playerView(): PlayerView {
    const state = this.engine.player.getState();
    const torrent = state.media?.sourceKind === 'torrent' ? this.torrent : null;
    return {
      status: state.status,
      paused: state.paused,
      position: state.position,
      duration: state.duration,
      live: state.media?.live === true,
      volume: state.volume,
      muted: state.muted,
      ahead: state.buffering.cacheAheadSeconds ?? 0,
      audio: toTracks(state.audioTracks),
      subtitles: toTracks(state.subtitleTracks),
      audioId: state.selectedAudioId,
      subtitleId: state.selectedSubtitleId,
      network: torrent ? { peers: torrent.peers, speed: torrent.downloadSpeed } : null,
    };
  }

  /* ---------- versões novas ---------- */

  private async checkUpdate(): Promise<void> {
    if (this.update.state !== 'new') return;
    const found = await findUpdate(this.engine.config.updateUrl);
    if (!found || this.update.state !== 'new') return;
    this.release = found;
    this.changed();
  }

  private setUpdate(update: Partial<typeof this.update>): void {
    this.update = { ...this.update, ...update };
    this.changed();
  }

  private get sharing(): Sharing {
    if (!this.host.sharing) throw new Error('Este aparelho ainda não transmite a tela.');
    return this.host.sharing;
  }

  /* ---------- salas ---------- */

  private track(room: RoomHost | RoomGuest): void {
    room.on('change', () => this.changed());
    room.on('queue', () => this.changed());
    room.on('activity', (activity) => this.push('notice', activityText(activity)));
    room.on('linkFailed', (reason) => this.push('notice', reason));
    room.on('media', () => this.changed());
    room.on('signal', (signal) => this.host.pushToMain('signal', signal));
    room.on('closed', (reason) => {
      if (reason) this.push('notice', reason);
      for (const key of [...this.calling.keys()]) this.endCall(key);
      this.changed();
    });
    this.changed();
  }

  private endCall(key: string): void {
    clearTimeout(this.calling.get(key));
    this.calling.delete(key);
  }

  private refuseGuest(): void {
    if (this.engine.room?.role === 'guest') throw new Error('Nesta sala, quem escolhe o filme é quem criou. Você pode pôr links na fila.');
  }

  private async enter(code: string, name: string): Promise<void> {
    if (this.engine.playback.current) await this.engine.playback.stop();
    this.stage = null;
    this.track(await this.engine.joinRoom(code, name));
    this.push('openStage', null);
  }

  private remember(meta: { id: string; background?: string }): void {
    if (meta.background && /^https?:/i.test(meta.background)) this.art.set(meta.id, meta.background);
  }

  /* ---------- da interface para o motor ---------- */

  readonly api: Api = {
    world: () => this.world(),

    types: () => {
      const found = this.engine.addons.listCatalogs().filter((c) => toList(c) !== null).map((c) => c.type);
      return [...new Set(['movie', 'series', ...found])];
    },
    lists: async (type: string) => {
      await this.start();
      return this.engine.addons.listCatalogs(type).map(toList).filter((l) => l !== null);
    },
    catalog: async (type, key, option, skip) => {
      await this.start();
      const catalog = this.engine.addons.listCatalogs(type).find((c) => `${c.transportUrl}|${c.id}` === key);
      if (!catalog) throw new Error('Este catálogo não existe mais.');
      const { metas } = await this.engine.addons.getCatalog(catalog.transportUrl, type, catalog.id, {
        ...(option ? { genre: option } : {}),
        ...(skip > 0 ? { skip } : {}),
      });
      for (const meta of metas) this.remember(meta);
      return metas.map(toCard);
    },
    search: async (query) => {
      await this.start();
      const { groups, errors } = await this.engine.addons.search(query);
      const found = new Map<string, ReturnType<typeof toCard>>();
      for (const meta of groups.flatMap((g) => g.metas)) if (!found.has(meta.id)) found.set(meta.id, toCard(meta));
      if (found.size === 0 && errors.length > 0) throw new Error(`A busca falhou: ${errors[0]!.message}`);
      return [...found.values()];
    },
    title: async (type, id) => {
      await this.start();
      const meta: MetaDetail | null = await this.engine.addons.getMeta(type, id);
      if (!meta) throw new Error('Nenhum addon tem os detalhes deste título.');
      this.remember(meta);
      return toPage(meta);
    },
    sources: async (type, videoId) => {
      const { groups, errors } = await this.engine.addons.getStreams(type, videoId);
      if (this.sources.size > MAX_SOURCES) this.sources.clear();
      const search = ++this.searches;
      const list = groups.flatMap(({ addonId, addonName, streams }) =>
        streams.map((stream) => {
          const id = String(this.nextSource++);
          const view = toSource(stream, id, addonName);
          if (view.playable) this.sources.set(id, { stream, addonId, quality: view.quality, search });
          return view;
        }),
      );
      return { list, errors: errors.map((e) => `${e.addonName}: ${e.message}`) };
    },
    image: async (url) => {
      if (!/^https?:\/\//i.test(url)) throw new Error('Imagem inválida.');
      const { ok, bytes } = await this.host.fetchImage(url, AbortSignal.timeout(IMAGE_TIMEOUT_MS));
      if (!ok || bytes.length > MAX_IMAGE_BYTES) throw new Error('Imagem indisponível.');
      return bytes;
    },

    play: ({ type, id, name }, videoId, sourceId) => {
      this.refuseGuest();
      const source = this.sources.get(sourceId);
      if (!source) throw new Error('Escolha uma fonte de novo.');
      const request = ({ stream, addonId }: { stream: Stream; addonId: string }): PlayRequest => ({ stream, addonId, type, metaId: id, videoId, title: name });
      // Se a escolhida falhar, vêm as outras da mesma busca, começando pelas de mesma qualidade.
      const others = [...this.sources.values()]
        .filter((s) => s.search === source.search && s !== source)
        .sort((a, b) => Number(b.quality === source.quality) - Number(a.quality === source.quality));
      // As falhas chegam pelo andamento da reprodução.
      this.engine.playback
        .play(request(source), others.map(request))
        .catch(() => undefined);
    },
    command: (command) => this.engine.player.execute(command),
    next: async () => {
      const { room, playback } = this.engine;
      if (room?.role === 'guest') {
        room.next();
        return;
      }
      if (!(await playback.playNext())) throw new Error('Não há próximo episódio nem link na fila.');
    },
    stop: async () => {
      this.stage = null;
      await this.engine.playback.stop();
      this.showStage();
    },
    reopen: () => {
      if (this.engine.room?.role === 'guest') this.engine.room.reopen();
    },
    fullscreen: (on) => this.host.setFullscreen(on),
    place: (box) => this.host.place(box),
    focus: () => {
      if (!this.host.isFocused()) this.host.focus();
    },
    openStage: () => {
      this.push('openStage', null);
      this.host.focus();
    },
    announce: (text) => this.push('notice', text),
    zap: (step) => this.host.pushToMain('zap', step),

    addLink: async (url) => {
      await this.start();
      const { engine } = this;
      const guest = engine.room?.role === 'guest';
      if (!guest && engine.links.needsDownload(url)) this.push('notice', 'Baixando o suporte a esse site. É só na primeira vez.');
      const added = await engine.addLink(url);
      if (guest) return 'Link enviado para a sala';
      const idle = !engine.playback.current || this.stage?.phase === 'failed';
      if (idle && added.length === engine.queue.length) {
        engine.playback.playNext().catch(() => undefined);
        return null;
      }
      return added.length === 1 ? `Na fila: ${added[0]!.title}` : `${added.length} vídeos na fila`;
    },
    removeLink: (id) => this.engine.removeLink(id),
    playQueue: async () => {
      this.refuseGuest();
      if (this.engine.queue.length > 0) this.engine.playback.playNext().catch(() => undefined);
    },

    openRoom: async (name) => {
      await this.start();
      this.track(await this.engine.createRoom(name));
    },
    joinRoom: async (code, name) => {
      await this.start();
      await this.enter(code, name);
    },
    leaveRoom: async () => {
      await this.engine.leaveRoom();
      this.changed();
    },
    call: async (key) => {
      const { friends } = this.engine;
      if (!this.engine.room) this.track(await this.engine.createRoom(friends.name ?? this.host.userName ?? systemName()));
      const { room } = this.engine;
      if (!room) return;
      friends.invite(key, room.code);
      this.endCall(key);
      this.calling.set(
        key,
        setTimeout(() => {
          this.calling.delete(key);
          this.changed();
        }, CALL_TIMEOUT_MS),
      );
      this.changed();
    },
    answer: async (key, join) => {
      const { friends } = this.engine;
      const invite = friends.invites.find((i) => i.key === key);
      if (!invite) throw new Error('Este convite não vale mais.');
      friends.answerInvite(key, !join);
      if (join) await this.enter(invite.roomCode, friends.name ?? this.host.userName ?? systemName());
    },

    shareSources: async (kind) => this.sharing.sources(kind),
    pickSource: (id) => this.sharing.pick(id),
    startShare: async (title) => {
      const { room } = this.engine;
      if (!room) throw new Error('Abra ou entre em uma sala para compartilhar a tela.');
      await room.startShare(title);
      this.changed();
    },
    stopShare: () => {
      this.engine.room?.stopShare();
      this.changed();
    },
    signal: (to, data) => this.engine.room?.signal(to, data),
    listenSounds: (on) => this.sharing.listenSounds(on),
    chooseSounds: (keys) => this.sharing.chooseSounds(keys),

    installUpdate: async () => {
      const { release } = this;
      if (!release || this.update.state === 'working') return;
      this.setUpdate({ state: 'working', progress: null, message: null });
      try {
        await this.host.updating.install(release, (progress) => this.setUpdate({ progress }));
        this.setUpdate({ state: 'ready' });
      } catch (err) {
        this.setUpdate({ state: 'failed', message: err instanceof Error ? err.message : String(err) });
      }
    },
    restart: () => this.host.updating.restart(),

    setName: async (name) => {
      const { friends } = this.engine;
      await friends.setName(name);
      void friends.start().catch(() => undefined);
    },
    setProfile: async (name, avatar) => {
      await this.engine.setProfile(name, avatar);
      void this.engine.friends.start().catch(() => undefined);
      this.changed();
    },
    setVisible: (visible) => this.engine.friends.setVisible(visible),
    friendCode: () => this.engine.friends.code(),
    addFriend: async (code) => {
      const { friends } = this.engine;
      const { key, accepted } = await friends.add(code);
      if (accepted) return 'Vocês agora são amigos';
      if (!friends.visible) return 'Pedido guardado. Ele vai quando você voltar a ficar online.';
      return (await friends.delivered(key, DELIVERY_TIMEOUT_MS))
        ? 'Pedido enviado. A pessoa aparece online quando aceitar.'
        : 'Pedido guardado. Ele chega quando vocês dois estiverem com o KINO aberto.';
    },
    acceptFriend: (key) => this.engine.friends.accept(key),
    removeFriend: (key) => this.engine.friends.remove(key),

    addons: () => this.engine.addons.list().map(toAddon),
    installAddon: async (url) => {
      await this.start();
      return (await this.engine.addons.install(url)).manifest.name;
    },
    removeAddon: async (url) => {
      await this.engine.addons.remove(url);
    },

    copy: (text) => this.host.copy(text),
    frame: (color, ink) => {
      if (/^#[\da-f]{6}$/i.test(color) && /^#[\da-f]{6}$/i.test(ink)) this.host.setFrame(color, ink);
    },
  };
}
