import type { NowPlaying, PlayerCommand, PlayerState } from '@kino/shared';
import type { ExternalSubtitle, LoadOptions, MpvController, PlayerEvents } from '../mpv/MpvController.js';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { errorMessage, createLogger } from '../util/logger.js';
import type { WebPlayer } from '../web/WebPlayer.js';

const log = createLogger('player');

export type PlayerKind = 'mpv' | 'web';

/**
 * O player em uso: o mpv para quase tudo, ou a aba do navegador para o YouTube.
 * O resto do KINO fala só com esta classe; eventos do player que está de fora são ignorados.
 */
export class Player extends TypedEmitter<PlayerEvents> {
  private kind: PlayerKind = 'mpv';

  constructor(
    private readonly mpv: MpvController,
    private readonly web: WebPlayer,
  ) {
    super();
    for (const [kind, player] of [['mpv', mpv], ['web', web]] as const) {
      const active = (): boolean => this.kind === kind;
      player.on('state', (state) => active() && this.emit('state', state));
      for (const event of ['ended', 'exited', 'recovering', 'opened', 'seek', 'restart'] as const) {
        player.on(event, () => active() && this.emit(event));
      }
    }
  }

  private get active(): MpvController | WebPlayer {
    return this.kind === 'mpv' ? this.mpv : this.web;
  }

  /** Escolhe o player do próximo conteúdo e para o outro. */
  async select(kind: PlayerKind): Promise<void> {
    if (kind === 'web') await this.web.start();
    if (kind === this.kind) return;
    const previous = this.active;
    this.kind = kind;
    this.active.setPreparing(true);
    if (previous.isRunning) {
      await previous.execute({ type: 'stop' }).catch((err: unknown) => log.debug(`Parada do player anterior: ${errorMessage(err)}`));
    }
    previous.setMedia(null);
    previous.setPreparing(false);
  }

  /** Endereço da aba do YouTube, quando é ela que está em uso. */
  get browserUrl(): string | null {
    return this.kind === 'web' ? this.web.url : null;
  }

  get isRunning(): boolean {
    return this.active.isRunning;
  }

  getState(): PlayerState {
    return this.active.getState();
  }

  setMedia(media: NowPlaying | null): void {
    this.active.setMedia(media);
  }

  setPreparing(preparing: boolean, error: string | null = null): void {
    this.active.setPreparing(preparing, error);
  }

  load(url: string, options?: LoadOptions): Promise<void> {
    return this.active.load(url, options);
  }

  execute(command: PlayerCommand): Promise<void> {
    return this.active.execute(command);
  }

  currentPosition(): Promise<number | null> {
    return this.active.currentPosition();
  }

  addSubtitle(subtitle: ExternalSubtitle): Promise<void> {
    return this.mpv.addSubtitle(subtitle);
  }

  autoSelectSubtitle(): Promise<void> {
    return this.mpv.autoSelectSubtitle();
  }

  async shutdown(): Promise<void> {
    await Promise.all([this.mpv.shutdown(), this.web.shutdown()]);
  }
}
