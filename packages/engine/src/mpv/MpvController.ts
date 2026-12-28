import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  INITIAL_PLAYER_STATE,
  type MediaTrack,
  type NowPlaying,
  type PlayerCommand,
  type PlayerState,
  type PlayerStatus,
  type TrackKind,
} from '@kino/shared';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { createLogger, errorMessage } from '../util/logger.js';
import { MpvConnectionError, MpvIpc, type MpvEvent, type MpvPropertyChange } from './MpvIpc.js';
import { compatArgs, isCrash, type CompatMode } from './compat.js';
import { MPV_INSTALL_HINT, locateMpv } from './locateMpv.js';

const log = createLogger('mpv');

/** Propriedades observadas para compor a telemetria. */
const OBSERVED_PROPERTIES = [
  'pause',
  'time-pos',
  'duration',
  'volume',
  'mute',
  'speed',
  'paused-for-cache',
  'cache-buffering-state',
  'demuxer-cache-duration',
  'seeking',
  'eof-reached',
  'idle-active',
  'track-list',
  'sub-delay',
  'fullscreen',
] as const;

/** Propriedades que mudam muitas vezes por segundo e cujo envio é limitado pelo throttle. */
const HIGH_FREQUENCY = new Set(['time-pos', 'demuxer-cache-duration', 'cache-buffering-state']);

export class PlayerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlayerError';
  }
}

/** O que o controlador usa do processo do mpv. */
export interface MpvProcess {
  readonly exitCode: number | null;
  readonly stderr: NodeJS.ReadableStream | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: 'error', listener: (err: NodeJS.ErrnoException) => void): unknown;
}

export interface MpvControllerOptions {
  /** `null` localiza o mpv automaticamente a cada inicialização. */
  mpvPath: string | null;
  extraArgs: string[];
  fullscreen: boolean;
  /** Janela do aplicativo em que o vídeo aparece; `null` = janela própria do mpv. */
  window: (() => string) | null;
  /** Substitui a execução do programa mpv. */
  launcher: ((args: string[]) => MpvProcess) | null;
  preferredSubtitleLangs: string[];
  telemetryIntervalMs: number;
  compat: CompatMode;
  /** yt-dlp do KINO, com que o mpv abre páginas de vídeo, e o Node que ele usa. */
  extractor: { program: string; runtime: string };
}

/** No Windows, traz o vídeo para a frente da camada em que o aplicativo desenha. */
const raiseScript = (): string => fileURLToPath(new URL('../../assets/raise.lua', import.meta.url));

/** Gravar o relatório de falha do sistema pode atrasar o fim do processo. */
const CRASH_EXIT_TIMEOUT_MS = 20_000;

export interface LoadOptions {
  title?: string;
  startTime?: number;
  /** Headers HTTP (ex.: `proxyHeaders.request` de addons Debrid). */
  headers?: Record<string, string>;
  /** Tempo máximo até o MPV abrir o arquivo (ms). Torrents podem demorar. */
  timeoutMs?: number;
  /** Abre o arquivo pausado (a sala espera todos carregarem). */
  paused?: boolean;
}

export interface ExternalSubtitle {
  url: string;
  title?: string;
  lang?: string;
  select?: boolean;
}

/** Eventos comuns ao mpv e ao player do navegador. */
export type PlayerEvents = {
  state: [PlayerState];
  /** Fim natural do arquivo (EOF). */
  ended: [];
  /** O processo do MPV encerrou (ex.: usuário fechou a janela). */
  exited: [];
  /** O mpv falhou e está sendo reaberto em modo compatível, no mesmo ponto. */
  recovering: [];
  /** O arquivo foi aberto; a primeira imagem vem no `restart` seguinte. */
  opened: [];
  /** O mpv começou um seek, pedido pelo KINO ou pela janela do player. */
  seek: [];
  /** A reprodução recomeçou após abrir o arquivo ou terminar um seek. */
  restart: [];
};

interface RawTrack {
  id?: number;
  type?: string;
  title?: string;
  lang?: string;
  codec?: string;
  default?: boolean;
  external?: boolean;
  selected?: boolean;
  'demux-channel-count'?: number;
}

function createSocketPath(): string {
  const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`;
  if (process.platform === 'win32') return `\\\\.\\pipe\\kino-mpv-${suffix}`;
  return path.join(os.tmpdir(), `kino-mpv-${suffix}.sock`);
}

function toNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Gerencia o processo do MPV e expõe uma API de alto nível:
 * carregamento de mídia, comandos de controle, faixas de áudio/legenda e telemetria contínua.
 */
export class MpvController extends TypedEmitter<PlayerEvents> {
  private process: MpvProcess | null = null;
  private ipc: MpvIpc | null = null;
  private socketPath: string | null = null;
  private starting: Promise<MpvIpc> | null = null;

  private readonly props = new Map<string, unknown>();
  private media: NowPlaying | null = null;
  private loading = false;
  private lastError: string | null = null;
  /** Seek absoluto pedido enquanto o arquivo ainda abria; aplicado ao fim do carregamento. */
  private pendingSeek: number | null = null;

  /** Conteúdo aberto, para reabrir se o mpv falhar. */
  private current: { url: string; options: LoadOptions } | null = null;
  private subtitles: ExternalSubtitle[] = [];
  /** `load` em andamento: ele mesmo tenta de novo se o mpv falhar. */
  private opening = false;
  private exit: Promise<void> = Promise.resolve();
  private recovery: Promise<void> | null = null;

  private defaultUserAgent = 'libmpv';
  private emitTimer: NodeJS.Timeout | null = null;
  private lastEmitAt = 0;
  private shuttingDown = false;

  constructor(private readonly options: MpvControllerOptions) {
    super();
  }

  getState(): PlayerState {
    const audioTracks = this.tracks('audio');
    const subtitleTracks = this.tracks('sub');
    const bufferingActive = this.props.get('paused-for-cache') === true;
    const cachePercent = toNumber(this.props.get('cache-buffering-state'));

    return {
      ...INITIAL_PLAYER_STATE,
      status: this.status(),
      paused: this.props.get('pause') === true,
      position: toNumber(this.props.get('time-pos')) ?? 0,
      // Ao vivo, a duração do mpv é só o que já chegou.
      duration: this.media?.live ? null : toNumber(this.props.get('duration')),
      volume: toNumber(this.props.get('volume')) ?? INITIAL_PLAYER_STATE.volume,
      muted: this.props.get('mute') === true,
      speed: toNumber(this.props.get('speed')) ?? 1,
      buffering: {
        active: bufferingActive || this.loading,
        percent: bufferingActive ? cachePercent : null,
        cacheAheadSeconds: toNumber(this.props.get('demuxer-cache-duration')),
      },
      audioTracks,
      subtitleTracks,
      selectedAudioId: audioTracks.find((t) => t.selected)?.id ?? null,
      selectedSubtitleId: subtitleTracks.find((t) => t.selected)?.id ?? null,
      subtitleDelay: toNumber(this.props.get('sub-delay')) ?? 0,
      fullscreen: this.props.get('fullscreen') === true,
      media: this.media,
      error: this.lastError,
      updatedAt: Date.now(),
    };
  }

  /** Atualiza o contexto "tocando agora" (definido pelo PlaybackService). */
  setMedia(media: NowPlaying | null): void {
    this.media = media;
    if (!media) this.current = null;
    this.scheduleEmit(true);
  }

  /** Indica que um carregamento está em preparação (ex.: aguardando peers do torrent). */
  setPreparing(preparing: boolean, error: string | null = null): void {
    this.loading = preparing;
    this.lastError = error;
    this.scheduleEmit(true);
  }

  /**
   * Carrega uma URL e aguarda o MPV abrir o arquivo (`file-loaded`).
   * Se o mpv falhar nesse meio-tempo, tenta mais uma vez em modo compatível.
   */
  async load(url: string, options: LoadOptions = {}): Promise<void> {
    const current = { url, options };
    this.current = current;
    this.subtitles = [];
    const wasCompat = this.options.compat.enabled;
    this.opening = true;
    try {
      await this.open(url, options);
    } catch (err) {
      await this.waitForExit();
      if (wasCompat || !this.options.compat.enabled || this.current !== current) throw err;
      await this.open(url, options);
    } finally {
      this.opening = false;
    }
  }

  private async open(url: string, options: LoadOptions): Promise<void> {
    const ipc = await this.ensureRunning();
    // No fim de um vídeo o mpv se pausa sozinho, e pode fazer isso de novo antes de abrir o próximo.
    const wasEnded = this.props.get('eof-reached') === true;
    this.loading = true;
    this.lastError = null;
    this.resetMediaProps();
    this.scheduleEmit(true);

    const headerFields = Object.entries(options.headers ?? {})
      .filter(([key]) => key.toLowerCase() !== 'user-agent')
      .map(([key, value]) => `${key}: ${value}`);
    const userAgent = Object.entries(options.headers ?? {}).find(([key]) => key.toLowerCase() === 'user-agent')?.[1];

    // Opções globais aplicadas ao próximo arquivo; redefinidas a cada carga para não vazar entre mídias.
    await ipc.setProperty('start', options.startTime && options.startTime > 0 ? `${options.startTime}` : 'none');
    await ipc.setProperty('force-media-title', options.title ?? '');
    await ipc.setProperty('http-header-fields', headerFields);
    await ipc.setProperty('user-agent', userAgent ?? this.defaultUserAgent);
    await ipc.setProperty('pause', options.paused === true);

    const loaded = this.waitForFileLoaded(ipc, options.timeoutMs ?? 120_000);
    try {
      this.pendingSeek = null;
      await ipc.command('loadfile', url, 'replace');
      await loaded.promise;
      if (wasEnded && !options.paused) await ipc.setProperty('pause', false);
      this.loading = false;
      if (this.pendingSeek !== null) {
        const target = this.pendingSeek;
        this.pendingSeek = null;
        await ipc.command('seek', target, 'absolute').catch(() => undefined);
      }
      this.scheduleEmit(true);
    } catch (err) {
      loaded.cancel();
      // Parado ou trocado por outro conteúdo: o estado já não é deste.
      if (this.current?.options === options) {
        this.loading = false;
        this.lastError = errorMessage(err);
        this.scheduleEmit(true);
      }
      throw err instanceof PlayerError ? err : new PlayerError(errorMessage(err));
    }
  }

  async addSubtitle(subtitle: ExternalSubtitle): Promise<void> {
    this.subtitles.push(subtitle);
    await this.sendSubtitle(await this.readyIpc(), subtitle);
  }

  private async sendSubtitle(ipc: MpvIpc, subtitle: ExternalSubtitle): Promise<void> {
    const flag = subtitle.select ? 'select' : 'auto';
    await ipc.command('sub-add', subtitle.url, flag, subtitle.title ?? subtitle.lang ?? 'Legenda', subtitle.lang ?? '');
  }

  /** Seleciona a primeira legenda no idioma preferido, se nenhuma estiver ativa. */
  async autoSelectSubtitle(): Promise<void> {
    const ipc = await this.readyIpc();
    const tracks = this.tracks('sub');
    if (tracks.some((t) => t.selected)) return;
    for (const lang of this.options.preferredSubtitleLangs) {
      const match = tracks.find((t) => t.lang?.toLowerCase() === lang.toLowerCase());
      if (match) {
        await ipc.setProperty('sid', match.id);
        return;
      }
    }
  }

  async execute(command: PlayerCommand): Promise<void> {
    const ipc = this.requireIpc();
    switch (command.type) {
      case 'play':
        if (await this.reopenLive()) return;
        await ipc.setProperty('pause', false);
        return;
      case 'pause':
        await ipc.setProperty('pause', true);
        return;
      case 'togglePause':
        if (await this.reopenLive()) return;
        await ipc.command('cycle', 'pause');
        return;
      case 'stop':
        this.current = null;
        await ipc.command('stop');
        this.media = null;
        this.loading = false;
        this.lastError = null;
        this.resetMediaProps();
        this.scheduleEmit(true);
        return;
      case 'seek': {
        if (!Number.isFinite(command.position)) throw new PlayerError('Posição de seek inválida.');
        if (this.media?.live) return;
        const mode = command.mode ?? 'absolute';
        if (this.loading) {
          // O mpv recusa seek antes de abrir o arquivo: guarda o destino absoluto e ignora relativos.
          if (mode === 'absolute') this.pendingSeek = Math.max(0, command.position);
          return;
        }
        const target = mode === 'percent' ? clamp(command.position, 0, 100) : command.position;
        await ipc.command('seek', target, mode === 'percent' ? 'absolute-percent' : mode);
        return;
      }
      case 'setVolume':
        await ipc.setProperty('volume', clamp(command.volume, 0, 130));
        return;
      case 'changeVolume':
        // `add` é atômico no mpv (respeita volume-max): toques rápidos não se anulam.
        await ipc.command('add', 'volume', command.delta);
        return;
      case 'setMuted':
        await ipc.setProperty('mute', command.muted);
        return;
      case 'setSpeed':
        await ipc.setProperty('speed', clamp(command.speed, 0.25, 4));
        return;
      case 'selectAudio':
        await ipc.setProperty('aid', command.trackId);
        return;
      case 'selectSubtitle':
        await ipc.setProperty('sid', command.trackId === null ? 'no' : command.trackId);
        return;
      case 'addSubtitle':
        await this.addSubtitle(command);
        return;
      case 'setSubtitleDelay':
        await ipc.setProperty('sub-delay', command.seconds);
        return;
      case 'setFullscreen':
        await ipc.setProperty('fullscreen', command.fullscreen);
        return;
    }
  }

  /** Um canal que saiu do ar não tem de onde continuar: play tenta abri-lo de novo. */
  private async reopenLive(): Promise<boolean> {
    if (!this.current || !this.media?.live || this.status() !== 'ended') return false;
    await this.load(this.current.url, { ...this.current.options, paused: false });
    return true;
  }

  /** Lê a posição direto do mpv, sem depender do último valor observado. */
  async currentPosition(): Promise<number | null> {
    return toNumber(await this.requireIpc().getProperty('time-pos').catch(() => null));
  }

  get isRunning(): boolean {
    return this.ipc?.connected === true;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.emitTimer) clearTimeout(this.emitTimer);
    const proc = this.process;
    const ipc = this.ipc;
    if (ipc?.connected) await ipc.command('quit').catch(() => undefined);
    ipc?.close();
    if (proc && proc.exitCode === null) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          proc.kill('SIGKILL');
          resolve();
        }, 2_000);
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    this.cleanupSocketFile();
  }

  /** Inicia o MPV (se necessário) e retorna o IPC conectado. */
  private ensureRunning(): Promise<MpvIpc> {
    if (this.ipc?.connected) return Promise.resolve(this.ipc);
    if (this.starting) return this.starting;
    this.starting = this.spawnMpv().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async spawnMpv(): Promise<MpvIpc> {
    this.cleanupSocketFile();
    const socketPath = createSocketPath();
    this.socketPath = socketPath;

    const window = this.options.window?.() ?? null;
    const args = [
      '--idle=yes',
      `--input-ipc-server=${socketPath}`,
      '--keep-open=yes',
      '--no-terminal',
      '--title=${?media-title:${media-title}}${!media-title:KINO}',
      // Dentro do aplicativo, os controles e o teclado são dele.
      ...(window
        ? [`--wid=${window}`, '--osc=no', '--input-default-bindings=no', '--input-vo-keyboard=no', '--input-cursor=no']
        : ['--osc=yes']),
      ...(window && process.platform === 'win32' ? [`--script=${raiseScript()}`, `--script-opts-append=kino_window=${window}`] : []),
      '--hr-seek=yes',
      '--hwdec=auto-safe',
      '--cache=yes',
      '--demuxer-max-bytes=200MiB',
      '--demuxer-max-back-bytes=100MiB',
      '--demuxer-readahead-secs=30',
      '--network-timeout=60',
      '--ytdl=yes',
      `--script-opts-append=ytdl_hook-ytdl_path=${this.options.extractor.program}${path.delimiter}yt-dlp`,
      `--ytdl-raw-options-append=js-runtimes=${this.options.extractor.runtime}`,
      // Acima de 1080p pesa muito em máquinas simples e em conexões comuns.
      '--ytdl-format=bestvideo[height<=?1080]+bestaudio/best[height<=?1080]/best',
      '--sub-auto=fuzzy',
      `--slang=${this.options.preferredSubtitleLangs.join(',')}`,
      ...(this.options.compat.enabled ? compatArgs() : []),
      ...(this.options.fullscreen && !window ? ['--fs'] : []),
      ...this.options.extraArgs,
    ];

    const { launcher } = this.options;
    const mpvPath = launcher ? 'interno' : locateMpv(this.options.mpvPath);
    log.info(`Iniciando mpv (${mpvPath})${this.options.compat.enabled ? ' em modo compatível' : ''}.`);
    const child: MpvProcess = launcher ? launcher(args) : spawn(mpvPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: false });
    this.process = child;
    this.exit = new Promise((resolve) => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });

    const spawnFailure = new Promise<never>((_, reject) => {
      child.once('error', (err: NodeJS.ErrnoException) => {
        const message =
          err.code === 'ENOENT'
            ? `O player mpv não está instalado. ${MPV_INSTALL_HINT}`
            : `Falha ao iniciar o mpv: ${err.message}`;
        reject(new PlayerError(message));
      });
      child.once('exit', (code) => reject(new PlayerError(`mpv encerrou durante a inicialização (código ${code}).`)));
    });
    spawnFailure.catch(() => undefined);

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) if (line.trim()) log.debug(`stderr: ${line.trim()}`);
    });
    child.once('exit', (code, signal) => this.onProcessExit(child, code, signal));

    const ipc = new MpvIpc(socketPath);
    await Promise.race([ipc.connect(10_000), spawnFailure]);
    this.ipc = ipc;

    ipc.on('property-change', (change) => this.onPropertyChange(change));
    ipc.on('event', (event) => this.onEvent(event));
    ipc.on('close', () => {
      if (this.ipc === ipc) this.ipc = null;
    });

    for (const name of OBSERVED_PROPERTIES) await ipc.observeProperty(name);
    const agent = await ipc.getProperty('user-agent').catch(() => null);
    if (typeof agent === 'string' && agent) this.defaultUserAgent = agent;
    log.info('mpv conectado via IPC.');
    return ipc;
  }

  private onProcessExit(child: MpvProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.process !== child) return;
    const position = toNumber(this.props.get('time-pos')) ?? 0;
    const paused = this.props.get('pause') === true;
    this.process = null;
    this.ipc?.close();
    this.ipc = null;
    this.cleanupSocketFile();
    this.props.clear();
    if (!this.shuttingDown) log.info(`mpv encerrado (código ${code ?? 'n/a'}${signal ? `, sinal ${signal}` : ''}).`);
    if (!this.shuttingDown && this.current && isCrash(code, signal) && this.options.compat.enable()) {
      log.warn('O mpv falhou; reabrindo em modo compatível.');
      this.loading = true;
      this.emit('recovering');
      this.scheduleEmit(true);
      if (!this.opening) {
        this.recovery = this.recover(this.current, position, paused).finally(() => {
          this.recovery = null;
        });
      }
      return;
    }
    this.media = null;
    this.current = null;
    this.loading = false;
    if (!this.shuttingDown) {
      this.emit('exited');
      this.scheduleEmit(true);
    }
  }

  /** Reabre o conteúdo de onde parou, com as legendas externas que já tinham sido adicionadas. */
  private async recover(current: { url: string; options: LoadOptions }, position: number, paused: boolean): Promise<void> {
    try {
      await this.open(current.url, {
        ...current.options,
        startTime: position > 0 ? position : current.options.startTime,
        paused,
      });
      if (this.current !== current) {
        // Pararam ou trocaram de conteúdo enquanto o mpv reabria.
        if (!this.current) await this.requireIpc().command('stop');
        return;
      }
      for (const subtitle of this.subtitles) await this.sendSubtitle(this.requireIpc(), subtitle).catch(() => undefined);
    } catch (err) {
      log.error(`Não foi possível reabrir o mpv: ${errorMessage(err)}`);
      if (this.current !== current || this.shuttingDown) return;
      this.media = null;
      this.current = null;
      this.emit('exited');
      this.scheduleEmit(true);
    }
  }

  /** Com o IPC fechado, espera o processo terminar para saber se foi uma falha. */
  private async waitForExit(): Promise<void> {
    if (this.ipc?.connected || !this.process) return;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CRASH_EXIT_TIMEOUT_MS);
    });
    await Promise.race([this.exit, timeout]);
    clearTimeout(timer);
  }

  /** IPC pronto para uso, aguardando uma eventual reabertura do mpv. */
  private async readyIpc(): Promise<MpvIpc> {
    await this.waitForExit();
    if (this.recovery) await this.recovery;
    return this.requireIpc();
  }

  private waitForFileLoaded(ipc: MpvIpc, timeoutMs: number): { promise: Promise<void>; cancel: () => void } {
    let cancel = (): void => undefined;
    const promise = new Promise<void>((resolve, reject) => {
      let started = false;
      const timer = setTimeout(() => finish(new PlayerError('Tempo esgotado ao abrir a mídia no mpv.')), timeoutMs);
      const onEvent = (event: MpvEvent): void => {
        if (event.event === 'start-file') started = true;
        else if (event.event === 'file-loaded' && started) finish();
        else if (event.event === 'end-file' && started && event.reason === 'error') {
          const detail = typeof event.file_error === 'string' ? event.file_error : 'erro desconhecido';
          finish(new PlayerError(`mpv não conseguiu abrir a mídia: ${detail}.`));
        } else if (event.event === 'end-file' && started && event.reason === 'stop') {
          finish(new PlayerError('A abertura foi cancelada.'));
        }
      };
      const onClose = (): void => finish(new MpvConnectionError('mpv encerrou durante o carregamento.'));
      const finish = (err?: Error): void => {
        clearTimeout(timer);
        ipc.off('event', onEvent);
        ipc.off('close', onClose);
        if (err) reject(err);
        else resolve();
      };
      cancel = () => finish();
      ipc.on('event', onEvent);
      ipc.on('close', onClose);
    });
    return { promise, cancel };
  }

  private onPropertyChange(change: MpvPropertyChange): void {
    this.props.set(change.name, change.data);
    if (change.name === 'eof-reached' && change.data === true && this.media) this.emit('ended');
    this.scheduleEmit(!HIGH_FREQUENCY.has(change.name));
  }

  private onEvent(event: MpvEvent): void {
    if (event.event === 'end-file' && event.reason === 'error') {
      this.lastError = typeof event.file_error === 'string' ? event.file_error : 'Erro de reprodução.';
      this.scheduleEmit(true);
    } else if (event.event === 'file-loaded') {
      this.emit('opened');
    } else if (event.event === 'seek') {
      this.emit('seek');
    } else if (event.event === 'playback-restart') {
      this.emit('restart');
    } else if (event.event === 'shutdown') {
      log.info('mpv solicitou encerramento.');
    }
  }

  private status(): PlayerStatus {
    if (this.loading) return 'loading';
    if (this.lastError) return 'error';
    if (!this.media || this.props.get('idle-active') === true) return 'idle';
    if (this.props.get('eof-reached') === true) return 'ended';
    if (this.props.get('paused-for-cache') === true) return 'buffering';
    if (this.props.get('seeking') === true && this.props.get('pause') !== true) return 'buffering';
    if (this.props.get('pause') === true) return 'paused';
    return 'playing';
  }

  private tracks(kind: TrackKind): MediaTrack[] {
    const raw = this.props.get('track-list');
    if (!Array.isArray(raw)) return [];
    return (raw as RawTrack[])
      .filter((t) => t.type === kind && typeof t.id === 'number')
      .map((t) => ({
        id: t.id as number,
        kind,
        title: t.title ?? null,
        lang: t.lang ?? null,
        codec: t.codec ?? null,
        isDefault: t.default === true,
        isExternal: t.external === true,
        selected: t.selected === true,
        channels: typeof t['demux-channel-count'] === 'number' ? t['demux-channel-count'] : null,
      }));
  }

  private resetMediaProps(): void {
    for (const key of ['time-pos', 'duration', 'track-list', 'eof-reached', 'paused-for-cache', 'demuxer-cache-duration']) {
      this.props.delete(key);
    }
  }

  /** Emite o estado imediatamente para mudanças discretas e com throttle para telemetria contínua. */
  private scheduleEmit(immediate: boolean): void {
    if (this.shuttingDown) return;
    const elapsed = Date.now() - this.lastEmitAt;
    if (immediate || elapsed >= this.options.telemetryIntervalMs) {
      if (this.emitTimer) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
      }
      this.lastEmitAt = Date.now();
      this.emit('state', this.getState());
      return;
    }
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.lastEmitAt = Date.now();
      this.emit('state', this.getState());
    }, this.options.telemetryIntervalMs - elapsed);
  }

  private requireIpc(): MpvIpc {
    if (!this.ipc?.connected) throw new PlayerError('O player não está em execução.');
    return this.ipc;
  }

  private cleanupSocketFile(): void {
    if (process.platform === 'win32' || !this.socketPath) return;
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      /* socket inexistente */
    }
  }
}
