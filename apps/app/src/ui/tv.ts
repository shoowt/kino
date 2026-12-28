import { $, call, esc } from './lib.js';
import * as remote from './remote.js';
import { live, place, view, type Screen } from './shell.js';

/** Onde o foco começa em cada tela, do mais ao menos provável. */
const START: Record<Screen, string[]> = {
  home: ['.door', '.bill .main', '.poster', '.tabs [aria-pressed=true]'],
  browse: ['.poster', '.wait button', '.cats [aria-pressed=true]'],
  tv: ['.channel[data-on]', '.channel', '.wait button', '.cats [aria-pressed=true]'],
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
const remembered = new Map<string, string>();
/** Filmes e Séries usam a mesma tela, cada uma com o seu lugar. */
const spot = (): string => (place.screen === 'browse' ? `browse/${place.section}` : place.screen);
const paneSpot = (pane: HTMLElement): string => `${spot()}|${pane.dataset.pane}`;
export const recall = (screen: Screen, key: string): void => void remembered.set(screen, key);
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
  const known = dialog.open ? undefined : remembered.get(spot());
  for (const selector of [...(known ? [known] : []), ...wanted]) {
    const found = remote.targets(inside).find((element) => element.matches(selector));
    if (!found) continue;
    chosen = selector === known ? null : found;
    if (found !== document.activeElement) remote.focus(found, true);
    return;
  }
}

/** Uma parte da tela está ao lado da outra, e não acima nem abaixo. */
function beside(one: HTMLElement, other: HTMLElement): boolean {
  const [a, b] = [one.getBoundingClientRect(), other.getBoundingClientRect()];
  return Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top) && (a.right <= b.left + 1 || b.right <= a.left + 1);
}

/** Por onde se entra em uma coluna: onde a pessoa estava, o que está escolhido ou o mais próximo. */
function enter(pane: HTMLElement, from: DOMRect): HTMLElement | null {
  const options = remote.targets(pane);
  const known = remembered.get(paneSpot(pane));
  const near = (element: HTMLElement): number => {
    const box = element.getBoundingClientRect();
    return Math.abs(box.top + box.bottom - from.top - from.bottom) + box.left / 100;
  };
  return (
    options.find((element) => element.matches('.cats [data-do=category][aria-pressed=true]')) ??
    (known ? options.find((element) => element.matches(known)) : undefined) ??
    options.reduce<HTMLElement | null>((best, element) => (!best || near(element) < near(best) ? element : best), null)
  );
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
  const pane = from.closest<HTMLElement>('[data-pane]');
  const sides = pane ? [...view.querySelectorAll<HTMLElement>('[data-pane]')].filter((other) => other !== pane && beside(pane, other)) : [];
  if (pane) {
    const within = remote.nearest(box, to, remote.targets(pane).filter((element) => element !== from));
    if (within) {
      remote.focus(within, quick);
      return;
    }
    if (to === 'left' || to === 'right') {
      const edge = pane.getBoundingClientRect();
      const gap = (other: HTMLElement): number => (to === 'left' ? edge.left - other.getBoundingClientRect().right : other.getBoundingClientRect().left - edge.right);
      const side = sides.filter((other) => gap(other) >= -1 && remote.targets(other).length > 0).sort((a, b) => gap(a) - gap(b))[0];
      const next = side ? enter(side, box) : null;
      if (next) remote.focus(next, quick);
      return;
    }
  }
  const inside = own ? remote.nearest(box, to, remote.targets(own).filter((element) => element !== from && !sides.some((side) => side.contains(element)))) : null;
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
let wasFull = false;
/** Com o controle, o vídeo abre direto em tela cheia: a miniatura no meio da página não serve para TV. */
export function fillScreen(): void {
  const { stage, fullscreen } = live.world;
  // Ao sair da tela cheia, o Android foca o primeiro botão da página; o certo é o da tela aberta.
  // Em tela cheia dá para trocar de canal: o foco volta no que está tocando.
  if (wasFull && !fullscreen && place.screen === 'tv') recall('tv', '.channel[data-on]');
  if (wasFull && !fullscreen && !dialog.open && (place.screen === 'tv' || !view.contains(document.activeElement))) start();
  wasFull = fullscreen;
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
    if (!key) return;
    remembered.set(spot(), key);
    const pane = element.closest<HTMLElement>('[data-pane]');
    if (pane) remembered.set(paneSpot(pane), key);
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

/** Depois de enviar um formulário, o foco vai para o que apareceu. */
export const settle = (): void => {
  if (lost()) start();
};

/** Esquece o foco guardado: a próxima visita à tela começa do botão principal. */
export const forget = (screen: Screen): void => void remembered.delete(screen);
