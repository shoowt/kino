import type { CatalogList, TitleCard } from '../api.js';
import { call, message } from './lib.js';

/** Catálogos separados por seção, para o menu da TV. */

export interface List extends CatalogList {
  /** Tipo com que o addon oferece a lista; os canais podem vir como `tv` ou `channel`. */
  type: string;
  /** Nome sem o que a seção já diz. */
  short: string;
  addon: string;
}

export interface Section {
  id: string;
  name: string;
  types: string[];
  /** `null` até a primeira busca. */
  lists: List[] | null;
  list: List | null;
  option: string;
  items: TitleCard[];
  /** O começo da primeira lista, que aparece no início. */
  first: TitleCard[];
  loading: boolean;
  loadingMore: boolean;
  done: boolean;
  error: string;
  /** Até onde a pessoa rolou, para voltar ao mesmo ponto. */
  scroll: number;
  /** Respostas de pedidos antigos são descartadas. */
  request: number;
}

const CHANNEL_TYPES = ['tv', 'channel', 'channels'];
const FIRST_ITEMS = 18;

const blank = (id: string, name: string, types: string[]): Section => ({
  id, name, types, lists: null, list: null, option: '', items: [], first: [], loading: false, loadingMore: false, done: false, error: '', scroll: 0, request: 0,
});

export const sections: Section[] = [blank('tv', 'TV', CHANNEL_TYPES), blank('movie', 'Filmes', ['movie']), blank('series', 'Séries', ['series'])];
export const section = (id: string): Section => sections.find((s) => s.id === id) ?? sections[0]!;
export const isChannel = (card: TitleCard): boolean => CHANNEL_TYPES.includes(card.type);

let changed: (section: Section) => void = () => undefined;
export const onSection = (listener: typeof changed): void => void (changed = listener);

/** “📺 Canais · Abertos, DiretoFlix BR” vira “Abertos”: a seção já diz que são canais. */
function clean(list: CatalogList, type: string): List {
  const comma = list.name.lastIndexOf(', ');
  const [whole, addon] = comma > 0 ? [list.name.slice(0, comma), list.name.slice(comma + 2)] : [list.name, ''];
  const bare = whole.replace(/^[^\p{L}\p{N}]+/u, '').replace(/^(canais|tv|filmes|s[ée]ries|movies|series|channels)\s*[·:|–—-]\s*/iu, '').trim() || whole;
  return { ...list, type, addon, short: bare.charAt(0).toUpperCase() + bare.slice(1) };
}

/** Listas com o mesmo nome se distinguem pelo addon. */
export function listName(list: List, all: List[]): string {
  const twin = all.some((other) => other !== list && other.short.toLowerCase() === list.short.toLowerCase());
  return twin && list.addon ? `${list.short} (${list.addon})` : list.short;
}

export async function openSection(target: Section): Promise<void> {
  if (target.loading || (target.lists && !target.error)) return;
  const current = ++target.request;
  Object.assign(target, { loading: true, error: '' });
  changed(target);
  try {
    const known = await call('types');
    const found = await Promise.all(target.types.filter((t) => known.includes(t)).map(async (type) => (await call('lists', type)).map((l) => clean(l, type))));
    if (current !== target.request) return;
    target.lists = found.flat();
    const again = target.lists.find((l) => l.key === target.list?.key);
    target.list = again ?? target.lists[0] ?? null;
    if (!again) target.option = '';
  } catch (err) {
    if (current !== target.request) return;
    Object.assign(target, { loading: false, error: message(err) });
    changed(target);
    return;
  }
  await loadItems(target);
}

export async function pickList(target: Section, key: string, option = ''): Promise<void> {
  const list = target.lists?.find((l) => l.key === key);
  if (!list) return;
  Object.assign(target, { list, option });
  await loadItems(target);
}

async function loadItems(target: Section): Promise<void> {
  const { list } = target;
  const current = ++target.request;
  Object.assign(target, { items: [], done: false, error: '', scroll: 0, loading: list !== null, loadingMore: false });
  if (!list) {
    changed(target);
    return;
  }
  if (list.required && !target.option) target.option = list.options[0] ?? '';
  changed(target);
  try {
    const items = await call('catalog', list.type, list.key, target.option, 0);
    if (current !== target.request) return;
    target.items = items;
    target.done = !list.paged || items.length === 0;
    if (target.first.length === 0) target.first = items.slice(0, FIRST_ITEMS);
  } catch (err) {
    if (current !== target.request) return;
    target.error = message(err);
  }
  target.loading = false;
  changed(target);
}

/** Continua a lista. Retorna só o que é novo. */
export async function moreItems(target: Section): Promise<TitleCard[]> {
  const { list } = target;
  if (!list || target.loading || target.loadingMore || target.done) return [];
  const current = target.request;
  target.loadingMore = true;
  try {
    const next = await call('catalog', list.type, list.key, target.option, target.items.length);
    if (current !== target.request) return [];
    const known = new Set(target.items.map((i) => i.id));
    const fresh = next.filter((i) => !known.has(i.id));
    target.items.push(...fresh);
    target.done = fresh.length === 0;
    return fresh;
  } catch {
    // Ao chegar de novo ao fim da lista, tenta outra vez.
    return [];
  } finally {
    if (current === target.request) target.loadingMore = false;
  }
}

/** Um addon entrou ou saiu: as listas podem ter mudado. */
export function resetSections(): void {
  for (const target of sections) {
    const opened = target.lists !== null || target.loading;
    target.request++;
    Object.assign(target, { lists: null, loading: false, first: [], error: '' });
    if (opened) void openSection(target);
  }
}

export function findCard(id: string): TitleCard | null {
  for (const target of sections) {
    const found = target.items.find((i) => i.id === id) ?? target.first.find((i) => i.id === id);
    if (found) return found;
  }
  return null;
}
