import type { CatalogList, TitleCard } from '../api.js';
import { $, call, esc, message } from './lib.js';
import { isTv } from './remote.js';
import { actions, genre, go, image, isLink, place, poster, render, screens, tint, view } from './shell.js';
import { openTitle } from './title.js';

const TYPES: Record<string, string> = { movie: 'Filmes', series: 'Séries', anime: 'Animes', channel: 'Canais', channels: 'Canais', tv: 'TV' };
/** Mais listas que isso vão para um menu, para não encher a linha. */
const MAX_TABS = 4;
const SEARCH_DELAY_MS = 350;

const state = {
  types: ['movie', 'series'],
  type: 'movie',
  lists: [] as CatalogList[],
  list: null as CatalogList | null,
  option: '',
  items: [] as TitleCard[],
  loading: true,
  loadingMore: false,
  done: false,
  error: '',
  featured: null as TitleCard | null,
  query: '',
  results: [] as TitleCard[],
};
/** Respostas de pedidos antigos são descartadas. */
let request = 0;
let searchTimer = 0;

const label = (type: string): string => TYPES[type] ?? type.charAt(0).toUpperCase() + type.slice(1);
const refresh = (): void => {
  if (place.screen !== 'home') return;
  const top = view.scrollTop;
  render();
  view.scrollTop = top;
};

async function loadLists(): Promise<void> {
  const current = ++request;
  Object.assign(state, { loading: true, error: '', items: [], done: false });
  refresh();
  try {
    const [types, lists] = await Promise.all([call('types'), call('lists', state.type)]);
    if (current !== request) return;
    state.types = types;
    state.lists = lists;
    state.list = lists.find((l) => l.key === state.list?.key) ?? lists.find((l) => l.name === state.list?.name) ?? lists[0] ?? null;
    state.option = '';
  } catch (err) {
    if (current !== request) return;
    state.error = message(err);
  }
  await loadItems();
}

async function loadItems(): Promise<void> {
  const { list, type } = state;
  const current = ++request;
  Object.assign(state, { items: [], done: false, loading: list !== null });
  if (!list) {
    refresh();
    return;
  }
  state.error = '';
  if (list.required && !state.option) state.option = list.options[0] ?? '';
  refresh();
  try {
    const items = await call('catalog', type, list.key, state.option, 0);
    if (current !== request) return;
    state.items = items;
    state.done = !list.paged || items.length === 0;
    if (!state.featured) state.featured = items.find((i) => i.background && i.text) ?? null;
  } catch (err) {
    if (current !== request) return;
    state.error = `Não foi possível carregar o catálogo. ${message(err)}`;
  }
  state.loading = false;
  refresh();
}

async function loadMore(): Promise<void> {
  const { list } = state;
  if (!list || state.loadingMore || state.done || state.loading) return;
  const current = request;
  state.loadingMore = true;
  try {
    const next = await call('catalog', state.type, list.key, state.option, state.items.length);
    if (current !== request) return;
    const known = new Set(state.items.map((i) => i.id));
    const fresh = next.filter((i) => !known.has(i.id));
    state.items.push(...fresh);
    state.done = fresh.length === 0;
    if (place.screen !== 'home' || state.query) return;
    $('.posters')?.insertAdjacentHTML('beforeend', fresh.map(poster).join(''));
    if (state.done) $('.more')?.remove();
  } catch {
    // O botão continua na tela para tentar de novo.
    if (current === request) $('.more')?.replaceChildren('Tentar carregar mais');
  } finally {
    state.loadingMore = false;
  }
}

export function search(text: string): void {
  const query = isLink(text) ? '' : text.trim();
  if (query === state.query) return;
  state.query = query;
  clearTimeout(searchTimer);
  const current = ++request;
  if (!query) {
    // A busca pode ter interrompido o catálogo.
    if (state.loading || state.items.length === 0) void loadItems();
    else refresh();
    return;
  }
  Object.assign(state, { loading: true, results: [], error: '' });
  if (place.screen === 'home') refresh();
  else go('home');
  searchTimer = window.setTimeout(async () => {
    try {
      const results = await call('search', query);
      if (current !== request) return;
      state.results = results;
    } catch (err) {
      if (current !== request) return;
      state.error = message(err);
    }
    state.loading = false;
    refresh();
  }, SEARCH_DELAY_MS);
}

export const searching = (): boolean => state.query !== '';

/** Um addon entrou ou saiu: as listas podem ter mudado. */
export function reloadHome(): void {
  if (!state.query) void loadLists();
}

function shelf(): string {
  if (state.error) return `<div class="wait">${esc(state.error)}<button class="quietline" data-do="reload">Tentar de novo</button></div>`;
  if (state.loading) return '<p class="wait">Carregando</p>';
  const items = state.query ? state.results : state.items;
  if (items.length === 0) {
    return state.query
      ? `<p class="none">Nada encontrado para “${esc(state.query)}”. Confira o nome ou tente o título original.</p>`
      : '<p class="none">Este catálogo está vazio. Escolha outra lista ou outro gênero.</p>';
  }
  const more = !state.query && !state.done ? '<button class="quietline more" data-do="more">Carregar mais</button>' : '';
  return `<div class="posters">${items.map(poster).join('')}</div>${more}`;
}

const watcher = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && void loadMore(), { root: view, rootMargin: '700px' });

screens.home = {
  render() {
    void tint(null);
    const { featured, list, query } = state;
    // De volta aos resultados, o campo mostra o que foi buscado.
    const field = $<HTMLInputElement>('#q')!;
    if (query && !field.value) field.value = query;
    const on = (yes: boolean): string => `aria-pressed="${yes}"`;
    const tabs = state.lists.slice(0, MAX_TABS);
    const rest = state.lists.slice(MAX_TABS);
    const options = list?.options ?? [];
    const all = list?.filter === 'year' ? 'Todos os anos' : 'Todos os gêneros';
    view.innerHTML = `${
      query || !featured
        ? ''
        : `<section class="bill"><div class="card"><h1 class="sign">${esc(featured.name)}</h1><p class="clamp">${esc(featured.text)}</p>
      <div class="acts"><button class="main" data-do="watch-featured">Assistir</button><button class="quietline" data-do="open" data-arg="${esc(featured.id)}">Ver detalhes</button></div></div>
      ${image(featured.background).replace('<img', '<img class="still"')}</section>`
    }<section class="wall">${
      query
        ? `<h1 class="pick" style="font-size:22px">Resultados para “${esc(query)}”</h1>`
        : `<div class="pick"><div class="tabs">${state.types.map((t) => `<button data-do="type" data-arg="${esc(t)}" ${on(t === state.type)}>${esc(label(t))}</button>`).join('')}</div>
      <div class="tabs small">${tabs.map((l) => `<button data-do="list" data-arg="${esc(l.key)}" ${on(l === list)}>${esc(l.name)}</button>`).join('')}</div>
      ${rest.length > 0 ? `<select id="more-lists" aria-label="Outros catálogos"><option value="">Outros catálogos</option>${rest.map((l) => `<option value="${esc(l.key)}" ${l === list ? 'selected' : ''}>${esc(l.name)}</option>`).join('')}</select>` : ''}
      ${options.length > 0 ? `<select id="option" aria-label="${list!.filter === 'year' ? 'Ano' : 'Gênero'}">${list!.required ? '' : `<option value="">${all}</option>`}${options.map((o) => `<option value="${esc(o)}" ${o === state.option ? 'selected' : ''}>${esc(genre(o))}</option>`).join('')}</select>` : ''}</div>`
    }${shelf()}</section>`;
    watcher.disconnect();
    const more = $('.more');
    if (more) watcher.observe(more);
  },
};

export const find = (id: string): TitleCard | null => [...state.results, ...state.items].find((i) => i.id === id) ?? (state.featured?.id === id ? state.featured : null);

actions.home = () => {
  $<HTMLInputElement>('#q')!.value = '';
  search('');
  go('home');
};
actions.type = (type) => {
  state.type = type;
  void loadLists();
};
actions.list = (key) => {
  state.list = state.lists.find((l) => l.key === key) ?? state.list;
  state.option = '';
  void loadItems();
};
actions.more = () => void loadMore();
actions.reload = () => {
  if (state.query) {
    const { query } = state;
    state.query = '';
    search(query);
  } else void loadLists();
};
actions.open = (id) => {
  const card = find(id);
  if (card) openTitle(card);
};
actions['watch-featured'] = () => {
  if (state.featured) openTitle(state.featured, true);
};

document.addEventListener('change', (event) => {
  const select = event.target as HTMLSelectElement;
  if (select.id === 'option') {
    state.option = select.value;
    void loadItems();
  } else if (select.id === 'more-lists' && select.value) void actions.list!(select.value, select);
});

// Na TV, quem carrega os catálogos é `iptv-data.ts`.
if (!isTv) void loadLists();
