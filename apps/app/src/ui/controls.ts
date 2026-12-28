import type { PlayerView, World } from '../api.js';
import { runShortcut, shortcut, type Shortcut } from './keys.js';
import { $, call, clock, esc, listen, message, toaster } from './lib.js';
import * as remote from './remote.js';

const IDLE_MS = 2_600;
/** Com o controle remoto, andar entre os botões leva mais tempo. */
const REMOTE_IDLE_MS = 4_500;
/** Espera para saber se o clique é duplo, que abre a tela cheia. */
const DOUBLE_CLICK_MS = 230;
const DOUBLE_TAP_MS = 300;
/** Quem toca com o dedo não tem o mouse parado sobre os controles. */
const HOVERS = matchMedia('(hover: hover)');

const seek = $<HTMLInputElement>('#seek')!;
const volume = $<HTMLInputElement>('#volume')!;
const tracks = $('#tracks')!;
const openTracks = $('#open-tracks')!;
const panel = $('#panel')!;
const say = toaster($('#notice')!);

let world: World = await call('world');
let player: PlayerView | null = null;
let dragging = false;
let idleTimer = 0;
let clickTimer = 0;
/** Os controles estavam escondidos quando o dedo encostou. */
let wasIdle = false;
let lastTap = { at: 0, side: 0 };

if (remote.supported) for (const button of document.querySelectorAll<HTMLElement>('[data-tip]')) button.dataset.tip = button.dataset.tip!.replace(/ \(.+\)$/, '');

/** Troca o ícone e o nome de um botão. */
function setButton(id: string, icon: string, label: string, key: string): void {
  const button = $(`#${id}`)!;
  if (button.getAttribute('aria-label') === label && button.dataset.icon === icon) return;
  button.dataset.icon = icon;
  button.querySelector('use')!.setAttribute('href', `#i-${icon}`);
  button.setAttribute('aria-label', label);
  // As teclas são do teclado do computador.
  button.dataset.tip = remote.supported ? label : `${label} (${key})`;
}

/** Na TV, os botões só aparecem em tela cheia: fora dela, o controle anda na interface. */
const isMini = (): boolean => innerHeight < 160 || (remote.isTv && !world.fullscreen);
const run = (action: Promise<unknown>): void => void action.catch((err: unknown) => say(message(err)));

function wake(): void {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = window.setTimeout(() => {
    if (HOVERS.matches && panel.matches(':hover')) wake();
    else if (tracks.hidden && !dragging && player?.status === 'playing') {
      document.body.classList.add('idle');
      if (remote.active) (document.activeElement as HTMLElement | null)?.blur();
    }
  }, remote.active ? REMOTE_IDLE_MS : IDLE_MS);
}

function closeTracks(): void {
  tracks.hidden = true;
  openTracks.setAttribute('aria-expanded', 'false');
}

function paintTime(position: number): void {
  const duration = player?.duration ?? 0;
  $('#time')!.textContent = player?.live ? 'AO VIVO' : duration ? `${clock(position)} / ${clock(duration)}` : clock(position);
  const at = duration ? (position / duration) * 100 : 0;
  seek.style.setProperty('--at', `${at}%`);
  seek.style.setProperty('--loaded', `${duration ? Math.min(100, at + ((player?.ahead ?? 0) / duration) * 100) : 0}%`);
}

let paintedTracks = '';
function paintTracks(): void {
  if (!player) return;
  const { audio, subtitles, audioId, subtitleId } = player;
  const button = (kind: string, id: number | null, label: string, on: boolean): string =>
    `<button data-${kind}="${id ?? ''}" aria-pressed="${on}">${esc(label)}</button>`;
  const html = `<section><h2>Áudio</h2>${audio.map((t) => button('audio', t.id, t.label, t.id === audioId)).join('') || '<p class="muted">Sem opções</p>'}</section>
    <section><h2>Legendas</h2>${button('sub', null, 'Sem legenda', subtitleId === null)}${subtitles.map((t) => button('sub', t.id, t.label, t.id === subtitleId)).join('')}</section>`;
  if (html === paintedTracks) return;
  paintedTracks = html;
  tracks.innerHTML = html;
}

/** Na TV, o nome do que está passando aparece junto com os botões. */
const what = document.createElement('p');
what.className = 'what';
if (remote.isTv) panel.prepend(what);

function paint(): void {
  what.textContent = world.stage?.title ?? '';
  document.body.classList.toggle('mini', isMini());
  setButton('full', world.fullscreen ? 'window' : 'full', world.fullscreen ? 'Sair da tela cheia' : 'Tela cheia', 'F');
  $('#next')!.hidden = !world.hasNext;
  const waiting = world.room?.waitingFor ?? [];
  const center = $('#center')!;
  const text =
    world.room && !world.room.connected
      ? 'Reconectando à sala'
      : waiting.length > 0
        ? `Esperando ${waiting.join(' e ')} carregar. Aperte play para começar sem esperar.`
        : player?.status === 'buffering' || player?.status === 'loading'
          ? 'Carregando'
          : player?.status === 'ended'
            ? player.live
              ? 'O canal parou de transmitir. Aperte play para tentar de novo.'
              : world.hasNext
              ? 'Fim. Aperte Próximo para continuar.'
              : 'Fim'
            : '';
  center.hidden = text === '';
  center.textContent = text;
  document.body.classList.toggle('live', player?.live === true);
  if (!player) return;
  const stopped = player.paused || player.status === 'ended';
  setButton('toggle', stopped ? 'play' : 'pause', stopped ? 'Continuar' : 'Pausar', 'espaço');
  const silent = player.muted || player.volume === 0;
  setButton('mute', silent ? 'muted' : player.volume < 50 ? 'low' : 'loud', player.muted ? 'Ligar o som' : 'Tirar o som', 'M');
  if (document.activeElement !== volume || !volume.matches(':active')) volume.value = String(player.volume);
  volume.style.setProperty('--at', `${(Number(volume.value) / 130) * 100}%`);
  if (!dragging) {
    seek.max = String(player.duration ?? 1);
    seek.value = String(player.position);
    paintTime(player.position);
  }
  seek.disabled = !player.duration;
  paintTracks();
  if (player.status !== 'playing') document.body.classList.remove('idle');
}

listen({
  world: (next) => {
    world = next;
    paint();
  },
  player: (next) => {
    const started = next.status === 'playing' && player?.status !== 'playing';
    player = next;
    paint();
    if (started) wake();
  },
  notice: (text) => {
    if (!isMini()) say(text);
  },
});

document.addEventListener('mousemove', () => HOVERS.matches && wake());
document.addEventListener('pointerdown', () => {
  wasIdle = document.body.classList.contains('idle');
  wake();
  void call('focus');
});
document.documentElement.addEventListener('mouseleave', () => {
  if (tracks.hidden && !dragging && player?.status === 'playing') document.body.classList.add('idle');
});
/** Um toque mostra ou esconde os controles; dois toques num dos lados pulam 10 segundos. */
function tap(event: MouseEvent): void {
  const side = event.clientX < innerWidth / 3 ? -1 : event.clientX > (innerWidth * 2) / 3 ? 1 : 0;
  const double = side !== 0 && !player?.live && side === lastTap.side && event.timeStamp - lastTap.at < DOUBLE_TAP_MS;
  lastTap = { at: event.timeStamp, side };
  if (double) {
    say(side < 0 ? '10 s para trás' : '10 s para a frente');
    run(runShortcut(side < 0 ? 'back' : 'ahead', world, player));
  } else if (!wasIdle && player?.status === 'playing') document.body.classList.add('idle');
}
$('#tap')!.addEventListener('click', (event) => {
  if (isMini()) {
    run(call('openStage'));
    return;
  }
  if (!tracks.hidden) {
    closeTracks();
    return;
  }
  if ((event as PointerEvent).pointerType === 'touch') {
    tap(event);
    return;
  }
  if (clickTimer) {
    clearTimeout(clickTimer);
    clickTimer = 0;
    run(runShortcut('fullscreen', world, player));
    return;
  }
  clickTimer = window.setTimeout(() => {
    clickTimer = 0;
    run(runShortcut('toggle', world, player));
  }, DOUBLE_CLICK_MS);
});
document.addEventListener('click', (event) => {
  const button = (event.target as Element).closest('button');
  if (!button) return;
  const { key, audio, sub } = button.dataset;
  if (key) run(runShortcut(key as Shortcut, world, player));
  else if (audio) run(call('command', { type: 'selectAudio', trackId: Number(audio) }));
  else if (sub !== undefined) run(call('command', { type: 'selectSubtitle', trackId: sub === '' ? null : Number(sub) }));
  else if (button === openTracks) {
    tracks.hidden = !tracks.hidden;
    openTracks.setAttribute('aria-expanded', String(!tracks.hidden));
    wake();
    if (remote.active && !tracks.hidden) (tracks.querySelector<HTMLElement>('[aria-pressed=true]') ?? remote.targets(tracks)[0])?.focus();
  }
});
const peek = $('#peek')!;
seek.addEventListener('mousemove', (event) => {
  const duration = player?.duration;
  if (!duration) return;
  const { left, width } = seek.getBoundingClientRect();
  const at = Math.min(1, Math.max(0, (event.clientX - left) / width));
  peek.hidden = false;
  peek.textContent = clock(at * duration);
  peek.style.left = `${Math.min(width - 30, Math.max(30, at * width))}px`;
});
seek.addEventListener('mouseleave', () => {
  peek.hidden = true;
});
seek.addEventListener('input', () => {
  dragging = true;
  paintTime(Number(seek.value));
});
function drop(): void {
  if (!dragging) return;
  const position = Number(seek.value);
  dragging = false;
  if (player) player = { ...player, position };
  run(call('command', { type: 'seek', position }));
  wake();
}
// Soltar no mesmo ponto não gera `change`: sem o segundo evento, a barra ficaria presa.
seek.addEventListener('change', drop);
seek.addEventListener('pointerup', () => setTimeout(drop));
volume.addEventListener('input', () => {
  volume.style.setProperty('--at', `${(Number(volume.value) / 130) * 100}%`);
  run(call('command', { type: 'setVolume', volume: Number(volume.value) }));
});
/** Setas e OK do controle remoto. Com os controles escondidos, os lados pulam no vídeo e OK pausa. */
function steer(event: KeyboardEvent): boolean {
  const to = remote.direction(event);
  if (!remote.supported || (!to && event.key !== 'Enter')) return false;
  const focused = document.activeElement as HTMLElement;
  const skip = (): void => {
    if (!player?.live) run(runShortcut(to === 'left' ? 'back' : 'ahead', world, player));
  };
  if (!tracks.hidden) {
    const from = tracks.contains(focused) ? focused : null;
    if (!to) return !from;
    const options = remote.targets(tracks);
    const next = from ? remote.nearest(from.getBoundingClientRect(), to, options.filter((option) => option !== from)) : options[0];
    if (next) remote.focus(next, event.repeat);
    return true;
  }
  const hidden = document.body.classList.contains('idle') || !panel.contains(focused);
  if (hidden && remote.isTv && player?.live) {
    // Num canal, como em qualquer TV: para cima e para baixo trocam, e OK mostra os botões.
    if (to === 'up' || to === 'down') run(call('zap', to === 'up' ? 1 : -1));
    else {
      wake();
      $('#toggle')!.focus();
    }
    return true;
  }
  wake();
  if (hidden) {
    if ((to === 'left' || to === 'right') && !player?.live) {
      skip();
      if (!seek.disabled) seek.focus();
    } else {
      $('#toggle')!.focus();
      if (!to && !event.repeat) run(runShortcut('toggle', world, player));
    }
    return true;
  }
  if (focused === seek) {
    if (to === 'left' || to === 'right') skip();
    else if (!to) run(runShortcut('toggle', world, player));
    else if (to === 'down') $('#toggle')!.focus();
    return true;
  }
  if (!to) return false;
  if (to === 'up' && !player?.live && !seek.disabled) seek.focus();
  const buttons = remote.targets($('.buttons')!).filter((button) => button !== volume);
  if (to === 'left' || to === 'right') buttons[buttons.indexOf(focused) + (to === 'left' ? -1 : 1)]?.focus();
  return true;
}
/** Botão de voltar: fecha as faixas e esconde os controles, antes de sair da tela cheia. */
addEventListener('kino-back', (event) => {
  if (!tracks.hidden) {
    closeTracks();
    openTracks.focus();
  } else if (remote.active && !document.body.classList.contains('idle') && player?.status === 'playing' && panel.contains(document.activeElement)) {
    document.body.classList.add('idle');
    (document.activeElement as HTMLElement).blur();
  } else return;
  event.preventDefault();
});
document.addEventListener('keydown', (event) => {
  if (remote.isTv && /^(Channel|Page)(Up|Down)$/.test(event.key)) {
    event.preventDefault();
    run(call('zap', event.key.endsWith('Up') ? 1 : -1));
    return;
  }
  if (steer(event)) {
    event.preventDefault();
    return;
  }
  // O OK do controle já aperta o botão focado.
  if (remote.supported && event.key === 'Enter') return;
  const name = shortcut(event);
  if (!name) return;
  if (name === 'leave-fullscreen' && !tracks.hidden) {
    closeTracks();
    return;
  }
  event.preventDefault();
  run(runShortcut(name, world, player));
});
addEventListener('resize', paint);
paint();
