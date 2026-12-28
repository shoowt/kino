import type { PlayerCommand, PlayerState } from '@kino/shared';
import type { Player } from '../player/Player.js';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { createLogger, errorMessage } from '../util/logger.js';
import type { Readiness } from './protocol.js';

const log = createLogger('room');

/** Tempo para o mpv refletir um comando antes de uma diferença contar como ação do usuário. */
const SETTLE_MS = 400;
/** No fim do arquivo o mpv pausa um instante antes de avisar que acabou. */
const MISMATCH_MS = 150;
/** Limite para a primeira imagem aparecer depois de abrir o arquivo. */
const FIRST_FRAME_TIMEOUT_MS = 10_000;
/** Buffer ou seek mais curto que isso não faz a sala esperar. */
const BUFFERING_GRACE_MS = 700;
/** Um seek que o mpv nunca confirmou deixa de valer como posição de referência. */
const SEEK_TIMEOUT_MS = 20_000;
/** Prazo para o mpv começar um seek pedido pela sala; depois disso, o seek é do usuário. */
const OWN_SEEK_START_MS = 3_000;

type LocalPlayerEvents = {
  /** O usuário pausou ou continuou (pelo terminal ou na janela do mpv). */
  userPause: [boolean];
  /** O usuário pulou para outra posição. */
  userSeek: [number];
  readiness: [Readiness];
};

/**
 * Player deste computador visto pela sala. Separa o que a sala mandou fazer do que o
 * usuário fez, inclusive pelos controles da própria janela do mpv.
 */
export class LocalPlayer extends TypedEmitter<LocalPlayerEvents> {
  private state: PlayerState;
  private expectedPaused: boolean;
  private lastCommandAt = 0;
  private lastSeekAt = 0;
  private bufferingSince: number | null = null;
  private lastReadiness: Readiness;
  /** Destino de um seek da sala ainda em andamento. */
  private seekTarget: number | null = null;
  private ownSeeks = 0;
  private seekStarted = false;
  private userSeeked = false;
  private userSeekAt = 0;
  private mismatchSince: number | null = null;
  /**
   * `file`: aguardando o arquivo abrir. `frame`: aberto, falta a primeira imagem — nesse intervalo
   * o mpv emite um seek próprio para a posição inicial, que não é do usuário.
   */
  private opening: 'file' | 'frame' | null = null;
  private openedAt = 0;

  private readonly timer: NodeJS.Timeout;
  private readonly unsubscribers: Array<() => void>;

  constructor(private readonly player: Player) {
    super();
    this.state = player.getState();
    this.expectedPaused = this.state.paused;
    this.lastReadiness = this.computeReadiness();
    this.unsubscribers = [
      player.on('state', (state) => {
        this.state = state;
        this.check();
      }),
      player.on('recovering', () => this.reset(this.expectedPaused)),
      player.on('opened', () => {
        if (this.opening !== 'file') return;
        this.opening = 'frame';
        this.openedAt = Date.now();
      }),
      player.on('seek', () => {
        if (this.opening) return;
        this.seekStarted = true;
        if (this.ownSeeks > 0 && Date.now() - this.lastSeekAt < OWN_SEEK_START_MS) this.ownSeeks -= 1;
        else {
          this.userSeeked = true;
          this.userSeekAt = Date.now();
        }
      }),
      player.on('restart', () => void this.onRestart()),
    ];
    this.timer = setInterval(() => this.check(), 200);
  }

  dispose(): void {
    clearInterval(this.timer);
    for (const off of this.unsubscribers) off();
    this.removeAllListeners();
  }

  /** Um novo conteúdo vai abrir, pausado ou não. */
  reset(paused: boolean): void {
    this.expectedPaused = paused;
    this.opening = 'file';
    this.mismatchSince = null;
    this.seekTarget = null;
    this.ownSeeks = 0;
    this.seekStarted = false;
    this.userSeeked = false;
    this.state = this.player.getState();
    this.check();
  }

  get readiness(): Readiness {
    return this.lastReadiness;
  }

  get position(): number {
    return Math.max(0, this.seekTarget ?? this.state.position);
  }

  get speed(): number {
    return this.state.speed;
  }

  get ended(): boolean {
    return this.state.status === 'ended';
  }

  /** Ao vivo, cada um está no ponto em que o canal chegou: não há posição em comum. */
  get live(): boolean {
    return this.state.media?.live === true;
  }

  get paused(): boolean {
    return this.expectedPaused;
  }

  /** Há um seek em andamento, da sala ou do usuário. */
  get seeking(): boolean {
    return this.seekTarget !== null || this.userSeeked;
  }

  private get active(): boolean {
    return this.state.status === 'playing' || this.state.status === 'paused' || this.state.status === 'buffering';
  }

  setPaused(paused: boolean): void {
    if (this.lastReadiness === 'loading') return;
    // Uma diferença com o vídeo ativo é uma ação do usuário que `check` ainda vai anunciar: não desfazer.
    if (this.expectedPaused === paused && (this.state.paused === paused || this.active)) return;
    this.expectedPaused = paused;
    this.run({ type: paused ? 'pause' : 'play' });
  }

  seek(position: number): void {
    if (this.lastReadiness === 'loading') return;
    this.seekTarget = position;
    this.ownSeeks += 1;
    this.lastSeekAt = Date.now();
    this.run({ type: 'seek', position, mode: 'absolute' });
  }

  setSpeed(speed: number): void {
    if (Math.abs(this.state.speed - speed) < 0.001) return;
    this.run({ type: 'setSpeed', speed });
  }

  private run(command: PlayerCommand): void {
    this.lastCommandAt = Date.now();
    this.player.execute(command).catch((err: unknown) => {
      if (command.type === 'seek') this.seekTarget = null;
      log.debug(`Comando da sala ignorado pelo player: ${errorMessage(err)}`);
    });
  }

  private async onRestart(): Promise<void> {
    if (this.opening === 'frame') {
      this.opening = null;
      this.check();
      return;
    }
    if (!this.seekStarted) return;
    const byUser = this.userSeeked;
    this.seekStarted = false;
    this.ownSeeks = 0;
    this.seekTarget = null;
    if (!byUser) return;
    const position = await this.player.currentPosition().catch(() => null);
    this.userSeeked = false;
    if (position !== null) this.emit('userSeek', Math.max(0, position));
  }

  private check(): void {
    const now = Date.now();
    if (this.seekTarget !== null && now - this.lastCommandAt > SEEK_TIMEOUT_MS) this.seekTarget = null;
    if (this.userSeeked && now - this.userSeekAt > SEEK_TIMEOUT_MS) this.userSeeked = false;
    if (this.opening === 'frame' && now - this.openedAt > FIRST_FRAME_TIMEOUT_MS) this.opening = null;
    // Pausado, o mpv não avisa que está carregando depois de um seek; sem isto a sala seguiria sem ele.
    if (this.state.status !== 'buffering' && !this.seeking) this.bufferingSince = null;
    else this.bufferingSince ??= now;

    const readiness = this.computeReadiness();
    if (readiness !== this.lastReadiness) {
      this.lastReadiness = readiness;
      if (readiness === 'ready') this.lastCommandAt = now;
      this.emit('readiness', readiness);
    }

    // No fim do arquivo o próprio mpv pausa; isso não é uma ação do usuário.
    if (!this.active || this.opening || this.state.paused === this.expectedPaused || now - this.lastCommandAt < SETTLE_MS) {
      this.mismatchSince = null;
      return;
    }
    this.mismatchSince ??= now;
    if (now - this.mismatchSince < MISMATCH_MS) return;
    this.mismatchSince = null;
    this.expectedPaused = this.state.paused;
    this.emit('userPause', this.state.paused);
  }

  private computeReadiness(): Readiness {
    switch (this.state.status) {
      case 'loading':
        return 'loading';
      case 'error':
        return 'failed';
      case 'idle':
        return 'idle';
      default:
        if (this.bufferingSince !== null && Date.now() - this.bufferingSince > BUFFERING_GRACE_MS) return 'buffering';
        return this.opening ? 'loading' : 'ready';
    }
  }
}
