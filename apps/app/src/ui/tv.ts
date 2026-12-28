import { $, call, esc } from './lib.js';
import * as remote from './remote.js';
import { live, place, view, type Screen } from './shell.js';

/** Onde o foco começa em cada tela, do mais ao menos provável. */
const START: Record<Screen, string[]> = {
  home: ['.bill .main', '.poster', '.tabs [aria-pressed=true]'],
  title: ['.side .main:not(:disabled)', '.film [data-do=back]'],
  room: ['.empty button', '[data-do=full]', '.now button'],
  friends: ['button', 'input'],
  addons: ['input', 'button'],
};
const dialog = $<HTMLDialogElement>('#dialog')!;
const party = $('#party')!;

const keyOf = (element: HTMLElement): string =>
  element.id ? `#${CSS.escape(element.id)}` : element.dataset.do ? `${element.matches('.poster') ? '.poster' : ''}[data-do="${CSS.escape(element.dataset.do)}"]${element.dataset.arg ? `[data-arg="${CSS.escape(element.dataset.arg)}"]` : ''}` : '';
/** O último botão focado em cada tela, para voltar a ele depois que a tela é refeita. */
const remembered = new Map<Screen, string>();
/** O botão que o KINO focou sozinho; se surgir um melhor antes de a pessoa sair dele, passa para o melhor. */
let chosen: HTMLElement | null = null;

const scope = (): HTMLElement => (dialog.open ? dialog : view);
const lost = (): boolean => {
  const element = document.activeElement as HTMLElement | null;
  return !element || element === document.body || element === view || element === dialog || (element.matches('button, input, select') && !element.isConnected) || (dialog.open && !dialog.contains(element));
};

function start(): void {
  if (!remote.active) return;
  const inside = scope();
  const wanted = dialog.open ? ['.main:not(:disabled)', 'input:not([type=file])', 'button'] : START[place.screen];
  const known = dialog.open ? undefined : remembered.get(place.screen);
  for (const selector of [...(known ? [known] : []), ...wanted]) {
    const found = remote.targets(inside).find((element) => element.matches(selector));
    if (!found) continue;
    chosen = selector === known ? null : found;
    if (found !== document.activeElement) remote.focus(found, true);
    return;
  }
}

function move(to: 'left' | 'right' | 'up' | 'down', quick: boolean): void {
  if (lost()) {
    start();
    if (!lost()) return;
  }
  const from = document.activeElement as HTMLElement;
  const box = from.getBoundingClientRect();
  const overlay = !party.hidden && place.screen !== 'room';
  // Primeiro na mesma parte da tela: o que rolou para cima não fica atrás do topo.
  const parts = dialog.open ? [dialog] : overlay ? [party, $('.top')!] : [$('.top')!, $('#invites')!, party, view, $('#row')!];
  const own = parts.find((part) => part.contains(from));
  const inside = own ? remote.nearest(box, to, remote.targets(own).filter((element) => element !== from)) : null;
  const onScreen = (element: HTMLElement): boolean => {
    const { top, bottom } = element.getBoundingClientRect();
    return top < innerHeight && bottom > 0;
  };
  const outside = (): HTMLElement | null => remote.nearest(box, to, parts.filter((part) => part !== own).flatMap(remote.targets).filter(onScreen));
  // Do topo, para cima, chega ao vídeo em miniatura, que fica depois do catálogo sem fim.
  const next = inside ?? outside() ?? (to === 'up' && own?.matches('.top') ? (remote.targets($('#row')!)[0] ?? null) : null);
  if (!next) {
    if (to === 'up') view.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  remote.focus(next, quick);
}

/** As opções de um menu, num quadro que o controle percorre. */
function openList(select: HTMLSelectElement): void {
  const options = [...select.options];
  const list = document.createElement('dialog');
  list.className = 'options';
  list.setAttribute('aria-label', select.getAttribute('aria-label') ?? 'Opções');
  list.innerHTML = options.map((option, index) => `<button data-option="${index}" aria-pressed="${option.selected}">${esc(option.text)}</button>`).join('');
  const back = keyOf(select);
  const close = (): void => {
    list.close();
    list.remove();
    const again = back ? view.querySelector<HTMLElement>(back) : null;
    if (again) remote.focus(again, true);
  };
  list.addEventListener('click', (event) => {
    const index = (event.target as HTMLElement).dataset.option;
    if (index === undefined) return;
    if (select.selectedIndex !== Number(index)) {
      select.selectedIndex = Number(index);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    close();
  });
  list.addEventListener('kino-close', close);
  list.addEventListener('keydown', (event) => {
    const to = remote.direction(event);
    if (!to) return;
    event.preventDefault();
    event.stopPropagation();
    const from = document.activeElement as HTMLElement;
    const next = remote.nearest(from.getBoundingClientRect(), to, remote.targets(list).filter((element) => element !== from));
    if (next) remote.focus(next, event.repeat);
  });
  document.body.append(list);
  list.showModal();
  remote.focus(list.querySelector<HTMLElement>('[aria-pressed=true]') ?? list.querySelector('button')!, true);
}

/** Fecha a lista de opções aberta, se houver. */
export function closeList(): boolean {
  const list = $('dialog.options');
  list?.dispatchEvent(new Event('kino-close'));
  return list !== null;
}

let filled = '';
/** Com o controle, o vídeo abre direto em tela cheia: a miniatura no meio da página não serve para TV. */
export function fillScreen(): void {
  const { stage, fullscreen } = live.world;
  const now = stage && stage.phase !== 'failed' ? `${stage.title}\n${stage.subtitle ?? ''}` : '';
  if (now === filled) return;
  filled = now;
  if (now && remote.active && place.screen === 'room' && !fullscreen) void call('fullscreen', true);
}

if (remote.supported) {
  document.addEventListener(
    'keydown',
    (event) => {
      if ($('dialog.options')) return;
      const focused = document.activeElement as HTMLElement;
      const to = remote.direction(event);
      const { stage, fullscreen } = live.world;
      if (fullscreen && stage && stage.phase !== 'failed' && !dialog.open) {
        // O player do mpv recebe as teclas direto; aqui chegam as do YouTube.
        event.preventDefault();
        event.stopPropagation();
        if (event.key === 'Enter' && !event.repeat) void call('command', { type: 'togglePause' });
        else if (to === 'left' || to === 'right') void call('command', { type: 'seek', position: to === 'left' ? -10 : 10, mode: 'relative' });
        return;
      }
      if (to) {
        // Com o teclado aberto, os lados andam no texto até a ponta dele.
        if (remote.typing(focused) && (to === 'left' || to === 'right')) {
          const { selectionStart, selectionEnd, value } = focused as HTMLInputElement;
          if (selectionStart !== selectionEnd || selectionStart !== (to === 'left' ? 0 : value.length)) return;
        }
        event.preventDefault();
        event.stopPropagation();
        move(to, event.repeat);
      } else if (event.key === 'Enter' && remote.press(focused, openList)) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    true,
  );
  document.addEventListener('focusin', ({ target }) => {
    const element = target as HTMLElement;
    if (element === chosen || !view.contains(element) || element === view) return;
    const key = keyOf(element);
    if (key) remembered.set(place.screen, key);
  });
  // As telas são refeitas inteiras: o foco volta para o mesmo botão ou para o principal.
  const repair = (): void => {
    if (lost() || document.activeElement === chosen) start();
  };
  new MutationObserver(repair).observe(view, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
  new MutationObserver(repair).observe(dialog, { childList: true, attributes: true, attributeFilter: ['open'] });
  new MutationObserver(() => {
    if (party.hidden) {
      if (remote.active && party.contains(document.activeElement)) remote.focus($('#party-button')!, true);
      else repair();
    }
    else if (remote.active && place.screen !== 'room' && !party.contains(document.activeElement)) {
      const first = remote.targets(party)[0];
      if (first) remote.focus(first, true);
    }
  }).observe(party, { childList: true, attributes: true, attributeFilter: ['hidden'] });
}

/** Esquece o foco guardado: a próxima visita à tela começa do botão principal. */
export const forget = (screen: Screen): void => void remembered.delete(screen);
