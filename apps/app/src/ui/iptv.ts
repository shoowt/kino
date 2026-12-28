import type { TitleCard } from '../api.js';
import { findCard, isChannel, listName, moreItems, onSection, openSection, pickList, resetSections, section, sections, type Section } from './iptv-data.js';
import { find, searching } from './home.js';
import { $, call, esc, message } from './lib.js';
import { phaseText } from './room.js';
import { actions, attempt, genre, go, image, live, place, poster, screens, tint, view } from './shell.js';
import { openTitle } from './title.js';
import { recall } from './tv.js';

/*
 * A interface da TV: menu com TV, Filmes e Séries, no estilo dos players de IPTV.
 * Só é carregada em aparelhos de TV; no computador e no celular, o início é o de `home.ts`.
 */

const SEARCH_MARGIN = '500px';
/** Trocando de canal depressa, só o último abre. */
const ZAP_DELAY_MS = 500;

/** Troca o conteúdo só quando muda, para não perder o foco nem piscar. */
const painted = new WeakMap<Element, string>();
function set(element: Element | null, html: string): void {
  if (!element || painted.get(element) === html) return;
  painted.set(element, html);
  element.innerHTML = html;
}

/* ---------- menu ---------- */

const nav = document.createElement('nav');
nav.className = 'sections';
nav.setAttribute('aria-label', 'Seções');
nav.innerHTML = `<button data-do="home">Início</button>${sections.map((s) => `<button data-do="section" data-arg="${s.id}">${s.name}</button>`).join('')}`;
$('.brand')!.after(nav);
$<HTMLInputElement>('#q')!.placeholder = 'Buscar';

export function paintNav(): void {
  const here = place.screen === 'home' ? (searching() ? '' : 'home') : place.screen === 'tv' || place.screen === 'browse' ? place.section : place.screen === 'title' ? place.section : '';
  for (const button of nav.children as HTMLCollectionOf<HTMLElement>) button.toggleAttribute('data-here', (button.dataset.arg ?? 'home') === here);
}

actions.section = (id) => {
  place.section = id;
  go(id === 'tv' ? 'tv' : 'browse');
  void openSection(section(id));
};

/* ---------- início ---------- */

const results = screens.home;

function door(target: Section): string {
  const inside =
    target.id === 'tv'
      ? `<span class="logos">${target.first.filter((c) => c.poster).slice(0, 9).map((c) => `<i data-name="${esc(c.name)}">${image(c.poster)}</i>`).join('')}</span>`
      : image(target.first.find((c) => c.background)?.background ?? null);
  return `<button class="door" data-do="section" data-arg="${target.id}">${inside}<b>${target.id === 'tv' ? 'TV ao vivo' : target.name}</b></button>`;
}

/** Sem logo, ou se ele não abrir, o nome do canal ocupa o lugar. */
const logo = (card: TitleCard): string => `<span data-name="${esc(card.name)}">${image(card.poster, 'loading="lazy"')}</span>`;

const tile = (card: TitleCard): string =>
  `<button class="tile" data-do="tune" data-arg="${esc(card.id)}">${logo(card)}<b>${esc(card.name)}</b></button>`;

function rail(target: Section): string {
  if (target.first.length === 0) return '';
  const name = target.lists?.[0]?.short ?? '';
  return `<section class="rail"><h2>${target.id === 'tv' ? 'Canais' : esc(target.name)}${name ? ` <span>${esc(name)}</span>` : ''}</h2>
    <div class="strip" data-pane="rail-${target.id}">${target.first.map(target.id === 'tv' ? tile : poster).join('')}</div></section>`;
}

screens.home = {
  render() {
    if (searching()) {
      results.render();
      return;
    }
    void tint(null);
    view.innerHTML = '<div class="lobby"><div class="doors" data-pane="doors"></div><div id="rails"></div></div>';
    this.update!();
  },
  update() {
    if (searching()) return;
    set($('.doors'), sections.map(door).join(''));
    set($('#rails'), sections.map(rail).join(''));
  },
};

/* ---------- filmes e séries ---------- */

function categories(target: Section): string {
  const { lists, list } = target;
  if (!lists) return '';
  const options = list?.options ?? [];
  const all = list && !list.required ? `<button data-do="option" data-arg="">${list.filter === 'year' ? 'Todos os anos' : 'Todos'}</button>` : '';
  return `${lists.map((l) => `<button data-do="category" data-arg="${esc(l.key)}">${esc(listName(l, lists))}</button>`).join('')}${
    options.length > 0 ? `<h2>${list!.filter === 'year' ? 'Anos' : 'Gêneros'}</h2>${all}${options.map((o) => `<button data-do="option" data-arg="${esc(o)}">${esc(genre(o))}</button>`).join('')}` : ''
  }`;
}

function paintCategories(target: Section): void {
  const box = $('.cats');
  set(box, categories(target));
  for (const button of box?.querySelectorAll<HTMLElement>('button') ?? [])
    button.setAttribute('aria-pressed', String(button.dataset.do === 'category' ? button.dataset.arg === target.list?.key : button.dataset.arg === target.option));
}

/** Aviso no lugar da lista, enquanto carrega ou quando não há o que mostrar. */
function notice(target: Section): string | null {
  if (target.error) return `<div class="wait">Não foi possível carregar. ${esc(target.error)}<button class="quietline" data-do="reload-section">Tentar de novo</button></div>`;
  if (target.loading || !target.lists) return '<p class="wait">Carregando</p>';
  if (target.lists.length === 0) return `<div class="wait">Nenhum dos seus addons tem ${target.id === 'tv' ? 'canais' : target.name.toLowerCase()}.<button class="quietline" data-do="addons">Instalar um addon</button></div>`;
  return target.items.length === 0 ? '<p class="wait">Não há nada nesta categoria.</p>' : null;
}

let watcher: IntersectionObserver | null = null;
/** Busca o resto da lista perto do fim dela. */
function watchEnd(scroller: HTMLElement, target: Section, list: () => Element | null, html: (card: TitleCard, index: number) => string): void {
  watcher?.disconnect();
  scroller.onscroll = () => (target.scroll = scroller.scrollTop);
  const end = $('.end', scroller);
  if (!end) return;
  watcher = new IntersectionObserver(
    async (entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      const count = target.items.length;
      const fresh = await moreItems(target);
      if (!end.isConnected) return;
      list()?.insertAdjacentHTML('beforeend', fresh.map((card, i) => html(card, count + i)).join(''));
      if (target.done) end.remove();
      else if (fresh.length > 0) {
        // Observar de novo confere se o fim continua à vista.
        watcher?.unobserve(end);
        watcher?.observe(end);
      }
    },
    { root: scroller, rootMargin: SEARCH_MARGIN },
  );
  watcher.observe(end);
}

let shown = '';
/** Pinta a lista de uma seção quando ela muda; o que já veio com a rolagem continua na página. */
function paintItems(target: Section, scroller: HTMLElement, wrap: string, html: (card: TitleCard, index: number) => string): void {
  const state = notice(target) ?? `${target.request}`;
  if (shown === state && scroller.childElementCount > 0) return;
  shown = state;
  const waiting = notice(target);
  scroller.innerHTML = waiting ?? `<div class="${wrap}">${target.items.map(html).join('')}</div>${target.done ? '' : '<i class="end"></i>'}`;
  scroller.scrollTop = target.scroll;
  watchEnd(scroller, target, () => $(`.${wrap}`, scroller), html);
}

screens.browse = {
  render() {
    void tint(null);
    shown = '';
    view.innerHTML = '<div class="shelves"><nav class="cats" data-pane="cats" aria-label="Categorias"></nav><div class="grid" data-pane="grid"></div></div>';
    this.update!();
  },
  update() {
    const target = section(place.section);
    paintCategories(target);
    paintItems(target, $('.grid')!, 'posters', poster);
  },
};

actions.category = (key) => void pickList(section(place.section), key);
actions.option = (option) => {
  const target = section(place.section);
  if (target.list) void pickList(target, target.list.key, option);
};
actions['reload-section'] = () => {
  const target = section(place.section);
  if (target.lists && target.list) void pickList(target, target.list.key, target.option);
  else void openSection(target);
};
const openCard = actions.open!;
actions.open = (id, element) => {
  const card = findCard(id) ?? find(id);
  if (!card) openCard(id, element);
  else if (isChannel(card)) void actions.tune!(id, element);
  else openTitle(card);
};

/* ---------- canais ---------- */

let tuned: TitleCard | null = null;
/** O último que abriu: se a troca falhar, é ele que continua. */
let playing: TitleCard | null = null;
/** Os canais entre os quais as setas trocam: os da categoria em que este foi escolhido. */
let lineup: TitleCard[] = [];
let tuning = '';
let tuneRequest = 0;
let zapTimer = 0;

const channel = (card: TitleCard, index: number): string =>
  `<button class="channel" data-do="tune" data-arg="${esc(card.id)}"><i>${index + 1}</i>${logo(card)}<b>${esc(card.name)}</b></button>`;

screens.tv = {
  render() {
    void tint(null);
    shown = '';
    view.innerHTML = `<div class="guide"><nav class="cats" data-pane="cats" aria-label="Categorias de canais"></nav><div class="channels" data-pane="channels"></div>
      <section class="tuner" data-pane="tuner"><div class="screen" data-video="tv"><div class="empty"></div></div><div class="tuned"></div></section></div>`;
    this.update!();
  },
  update() {
    const target = section('tv');
    const { stage } = live.world;
    paintCategories(target);
    paintItems(target, $('.channels')!, 'lineup', channel);
    for (const row of view.querySelectorAll<HTMLElement>('.channel')) row.toggleAttribute('data-on', row.dataset.arg === tuned?.id && (stage !== null || tuning !== ''));
    const text = tuning || (stage ? phaseText(stage) : 'Escolha um canal na lista.');
    const empty = $('.empty', view)!;
    empty.hidden = text === '';
    set(empty, `<p>${esc(text)}</p>`);
    const name = tuning ? tuned?.name : stage?.title;
    set(
      $('.tuned'),
      name
        ? `<h1>${esc(name)}</h1><div class="acts">${stage && !tuning ? '<button class="main" data-do="full">Tela cheia</button>' : ''}${tuned ? '<button class="quietline" data-do="channel-sources">Outras fontes</button>' : ''}<button class="quiet" data-do="stop-channel">Parar</button></div>`
        : '<p class="muted">OK abre o canal aqui. OK de novo ocupa a TV inteira, e lá as setas para cima e para baixo trocam de canal.</p>',
    );
  },
};

const repaint = (): void => {
  if (place.screen === 'tv') screens.tv.update!();
};

async function play(card: TitleCard): Promise<void> {
  const current = ++tuneRequest;
  tuning = 'Procurando o canal';
  repaint();
  let failure = '';
  try {
    let { list, errors } = await call('sources', card.type, card.id);
    if (current === tuneRequest && !list.some((s) => s.playable)) {
      // Alguns addons dão ao vídeo um código diferente do do canal.
      const page = await call('title', card.type, card.id);
      if (page.videoId !== card.id) ({ list, errors } = await call('sources', page.type, page.videoId));
    }
    if (current !== tuneRequest) return;
    const source = list.find((s) => s.playable);
    if (!source) throw new Error(errors[0] ?? 'Este canal está sem fonte agora. Tente outro.');
    await call('play', { type: card.type, id: card.id, name: card.name }, card.id, source.id);
    if (current === tuneRequest) playing = card;
  } catch (err) {
    failure = message(err);
  }
  if (current !== tuneRequest) return;
  const { stage } = live.world;
  const keeps = failure !== '' && playing !== null && playing !== card && stage !== null && stage.phase !== 'failed';
  if (keeps) tuned = playing;
  tuning = keeps ? '' : failure;
  repaint();
  // O vídeo que continua cobre a lista e o quadro: o aviso vai sobre ele.
  if (keeps || (failure && live.world.fullscreen)) void call('announce', `${card.name}: ${failure}`);
}

actions.tune = (id) => {
  const card = findCard(id) ?? find(id);
  if (!card) return;
  const { stage } = live.world;
  if (card.id === tuned?.id && !tuning && stage && stage.phase !== 'failed') {
    if (place.screen !== 'tv') go('tv');
    return attempt(() => call('fullscreen', true));
  }
  const target = section('tv');
  tuned = card;
  lineup = target.items.some((c) => c.id === id) ? target.items : target.first.some((c) => c.id === id) ? target.first : [card];
  clearTimeout(zapTimer);
  if (place.screen !== 'tv') {
    place.section = 'tv';
    go('tv');
    recall('tv', `.channel[data-arg="${CSS.escape(id)}"]`);
  }
  return play(card);
};

/** Canal seguinte ou anterior, com o vídeo em tela cheia. */
export function zap(step: number): void {
  const at = lineup.findIndex((c) => c.id === tuned?.id);
  if (at < 0 || lineup.length < 2 || !live.world.stage) return;
  const next = (at + step + lineup.length) % lineup.length;
  const card = lineup[next]!;
  tuned = card;
  recall('tv', `.channel[data-arg="${CSS.escape(card.id)}"]`);
  void call('announce', `${next + 1}  ${card.name}`);
  clearTimeout(zapTimer);
  zapTimer = window.setTimeout(() => void play(card), ZAP_DELAY_MS);
}

actions['channel-sources'] = () => {
  if (tuned) openTitle(tuned);
};
actions['stop-channel'] = () => {
  tuneRequest++;
  tuning = '';
  tuned = null;
  playing = null;
  return attempt(() => call('stop'));
};

/* ---------- mudanças ---------- */

onSection((target) => {
  if (place.screen === 'home') screens.home.update!();
  else if ((place.screen === 'browse' && place.section === target.id) || (place.screen === 'tv' && target.id === 'tv')) screens[place.screen].update!();
});
export const reload = resetSections;
for (const target of sections) void openSection(target);
