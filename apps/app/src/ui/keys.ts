import type { PlayerCommand } from '@kino/shared';
import type { PlayerView, World } from '../api.js';
import { call } from './lib.js';

export type Shortcut = 'toggle' | 'back' | 'ahead' | 'back1' | 'ahead1' | 'louder' | 'quieter' | 'mute' | 'next' | 'fullscreen' | 'leave-fullscreen';

const KEYS: Record<string, Shortcut> = {
  ' ': 'toggle',
  k: 'toggle',
  arrowleft: 'back',
  arrowright: 'ahead',
  j: 'back1',
  l: 'ahead1',
  arrowup: 'louder',
  arrowdown: 'quieter',
  m: 'mute',
  n: 'next',
  f: 'fullscreen',
  escape: 'leave-fullscreen',
};

export function shortcut(event: KeyboardEvent): Shortcut | undefined {
  return event.ctrlKey || event.altKey || event.metaKey ? undefined : KEYS[event.key.toLowerCase()];
}

/** Os mesmos atalhos do terminal, usados pela janela principal e pelos controles sobre o vídeo. */
export function runShortcut(name: Shortcut, world: World, player: PlayerView | null): Promise<unknown> {
  const send = (command: PlayerCommand): Promise<void> => call('command', command);
  switch (name) {
    case 'toggle':
      return send({ type: 'togglePause' });
    case 'back':
      return send({ type: 'seek', position: -10, mode: 'relative' });
    case 'ahead':
      return send({ type: 'seek', position: 10, mode: 'relative' });
    case 'back1':
      return send({ type: 'seek', position: -60, mode: 'relative' });
    case 'ahead1':
      return send({ type: 'seek', position: 60, mode: 'relative' });
    case 'louder':
      return send({ type: 'changeVolume', delta: 5 });
    case 'quieter':
      return send({ type: 'changeVolume', delta: -5 });
    case 'mute':
      return send({ type: 'setMuted', muted: !player?.muted });
    case 'next':
      return call('next');
    case 'fullscreen':
      return call('fullscreen', !world.fullscreen);
    case 'leave-fullscreen':
      return call('fullscreen', false);
  }
}
