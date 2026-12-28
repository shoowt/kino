import type { Box } from '../api.js';
import { loadAddons } from './addons.js';
import { reloadHome, search } from './home.js';
import { runShortcut, shortcut } from './keys.js';
import { $, call, listen } from './lib.js';
import { openParty, paintInvites, paintParty, paintRow } from './people.js';
import { addLink, dim } from './room.js';
import * as remote from './remote.js';
import { followShare, onShareChange, onSignal, onSound, onSounds, placeScreen, shareKey, watching } from './share.js';
import { actions, attempt, fitSigns, forms, go, isLink, live, place, render, say, screens } from './shell.js';
import { reloadSources } from './title.js';
import { closeList, fillScreen, forget, settle } from './tv.js';
import { paintUpdate } from './update.js';

const find = $<HTMLInputElement>('#q')!;
/** Menu, canais e categorias no estilo de um player de IPTV, só em aparelhos de TV. */
const iptv = remote.isTv ? await import('./iptv.js') : null;

/** Avisa onde está a área do vídeo na página: a janela dele fica exatamente por cima. */
let sentBox = 'null';
function trackVideo(): void {
  const where = place.screen === 'tv' ? 'tv' : live.world.fullscreen || place.screen === 'room' ? 'room' : 'mini';
  const area = live.world.stage && !document.querySelector('dialog[open]') ? $(`[data-video=${where}]`) : null;
  let box: Box | null = null;
  if (area) {
    const { x, y, width, height } = area.getBoundingClientRect();
    if (width > 0 && height > 0) box = { x, y, width, height, mini: where === 'mini' };
  }
  const next = JSON.stringify(box);
  if (next !== sentBox) {
    sentBox = next;
    void call('place', box);
  }
}
function follow(): void {
  trackVideo();
  requestAnimationFrame(follow);
}

function update(): void {
  followShare();
  document.body.classList.toggle('full', live.world.fullscreen && (live.world.stage !== null || watching()));
  if (live.world.fullscreen && live.world.stage && place.screen !== 'room' && place.screen !== 'tv') go('room');
  screens[place.screen].update?.();
  paintRow();
  paintParty();
  paintInvites();
  paintUpdate();
  placeScreen();
  dim();
  trackVideo();
  fillScreen();
  iptv?.paintNav();
}

listen({
  world: (world) => {
    const before = live.world;
    live.world = world;
    // O botão da página do filme depende da sala.
    const room = (w: typeof world): string => `${w.room?.role}${w.room?.people.length}`;
    if (place.screen === 'title' && room(before) !== room(world)) render();
    update();
  },
  player: (player) => {
    live.player = player;
    if (place.screen === 'room') screens.room.update!();
    dim();
  },
  notice: (text) => {
    // Com o vídeo do mpv na tela, o aviso aparece sobre ele.
    const { stage, fullscreen } = live.world;
    const overVideo = place.screen === 'room' && stage?.phase === 'started' && !stage.inPage;
    if (!fullscreen && !overVideo) say(text);
  },
  openStage: () => {
    if (remote.isTv && live.world.stage && (place.screen === 'tv' || place.screen === 'room')) {
      void attempt(() => call('fullscreen', true));
      return;
    }
    go('room');
    update();
  },
  zap: (step) => iptv?.zap(step),
  sounds: onSounds,
  sound: onSound,
  signal: (signal) => void onSignal(signal),
  addons: () => {
    void loadAddons();
    if (iptv) iptv.reload();
    else reloadHome();
    reloadSources();
  },
});

onShareChange(update);

document.addEventListener('click', (event) => {
  const button = (event.target as Element).closest<HTMLElement>('[data-do]');
  if (!button) return;
  const before = place.screen;
  void actions[button.dataset.do!]?.(button.dataset.arg ?? '', button);
  if (place.screen === before) return;
  if (place.screen !== 'home' && place.screen !== 'browse' && place.screen !== 'tv') forget(place.screen);
  update();
});
document.addEventListener('submit', (event) => {
  event.preventDefault();
  // Fecha o teclado da TV, e o foco vai para o que apareceu.
  if (remote.active && !document.querySelector('dialog[open]')) (document.activeElement as HTMLElement | null)?.blur();
  const form = event.target as HTMLFormElement;
  void forms[form.dataset.form ?? '']?.(form);
  update();
  if (remote.active) settle();
});
forms.find = () => {
  const text = find.value.trim();
  if (isLink(text)) {
    find.value = '';
    void addLink(text);
  } else search(text);
};
find.addEventListener('input', () => {
  search(find.value);
  update();
});
document.addEventListener('paste', (event) => {
  const text = event.clipboardData?.getData('text') ?? '';
  if ((event.target as Element).closest('input') || !isLink(text)) return;
  void addLink(text);
  update();
});
document.addEventListener('keydown', (event) => {
  if (place.screen === 'room' && watching() && !event.ctrlKey && !event.altKey && !event.metaKey && !(event.target as Element).closest('input[type=text], input:not([type])') && shareKey(event.key.toLowerCase())) {
    event.preventDefault();
    return;
  }
  if (place.screen !== 'room' || !live.world.stage || document.querySelector('dialog[open]')) return;
  const target = event.target as Element;
  const name = shortcut(event);
  if (!name || target.closest('input, select') || (name === 'toggle' && target.closest('button'))) return;
  if (live.world.stage.inPage && name === 'fullscreen') return;
  event.preventDefault();
  void attempt(() => runShortcut(name, live.world, live.player));
});
/** Botão de voltar do Android: desfaz uma coisa por vez; sem nada a desfazer, o sistema sai do KINO. */
addEventListener('kino-back', (event) => {
  const dialog = document.querySelector<HTMLDialogElement>('dialog[open]');
  if (closeList()) {
    // Só a lista de opções fecha.
  } else if (dialog) dialog.close();
  else if (live.world.fullscreen) void call('fullscreen', false);
  else if (!$('#party')!.hidden) openParty(false);
  else if (place.screen !== 'home') {
    if (place.screen === 'title') go(place.from);
    else go('home');
    update();
  } else if (find.value) void actions.home!('', find);
  else return;
  event.preventDefault();
});
addEventListener('resize', () => {
  fitSigns();
  trackVideo();
});

await document.fonts.load('850 40px Archivo').catch(() => undefined);
render();
update();
follow();
