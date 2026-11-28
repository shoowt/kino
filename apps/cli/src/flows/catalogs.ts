import type { CatalogDescriptor, ExtraArgs, MetaPreview } from '@kino/shared';
import pc from 'picocolors';
import { CliError, type Ctx } from '../context.js';
import { BACK, choose, notice, Separator, type ChoiceItem } from '../ui/prompt.js';
import { columns, fit, oneLine, renderTable, withSpinner } from '../ui/term.js';
import { openTitle } from './title.js';

export type MediaType = 'movie' | 'series';

/** Listas de destaque mapeadas para catálogos padrão do Cinemeta (ou addons com os mesmos ids). */
export const LISTS = {
  popular: { catalogId: 'top', title: 'Populares' },
  rated: { catalogId: 'imdbRating', title: 'Mais bem avaliados' },
  new: { catalogId: 'year', title: 'Lançamentos' },
} as const;

export type ListName = keyof typeof LISTS;

const TYPE_ALIASES: Record<string, MediaType> = {
  movie: 'movie',
  movies: 'movie',
  filme: 'movie',
  filmes: 'movie',
  f: 'movie',
  m: 'movie',
  series: 'series',
  serie: 'series',
  'séries': 'series',
  'série': 'series',
  tv: 'series',
  s: 'series',
};

export function parseType(value: string | undefined): MediaType | undefined {
  if (value === undefined) return undefined;
  const type = TYPE_ALIASES[value.toLowerCase()];
  if (!type) throw new CliError(`Tipo desconhecido "${value}". Use "filmes" ou "series".`);
  return type;
}

export function typeLabel(type: string, plural = false): string {
  if (type === 'movie') return plural ? 'Filmes' : 'filme';
  if (type === 'series') return plural ? 'Séries' : 'série';
  return type;
}

/** Nomes de gênero em português → nomes usados pelo Cinemeta. */
const GENRE_PT: Record<string, string> = {
  acao: 'Action',
  aventura: 'Adventure',
  animacao: 'Animation',
  biografia: 'Biography',
  comedia: 'Comedy',
  crime: 'Crime',
  documentario: 'Documentary',
  drama: 'Drama',
  familia: 'Family',
  fantasia: 'Fantasy',
  'game-show': 'Game-Show',
  historia: 'History',
  terror: 'Horror',
  musica: 'Music',
  musical: 'Musical',
  misterio: 'Mystery',
  noticias: 'News',
  reality: 'Reality-TV',
  romance: 'Romance',
  ficcao: 'Sci-Fi',
  'ficcao-cientifica': 'Sci-Fi',
  scifi: 'Sci-Fi',
  esporte: 'Sport',
  esportes: 'Sport',
  'talk-show': 'Talk-Show',
  suspense: 'Thriller',
  guerra: 'War',
  faroeste: 'Western',
};

const GENRE_EN_TO_PT = Object.fromEntries(
  Object.entries(GENRE_PT)
    .filter(([pt]) => !['ficcao-cientifica', 'scifi', 'esportes'].includes(pt))
    .map(([pt, en]) => [en, pt]),
);

function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-');
}

export function genreOptions(descriptor: CatalogDescriptor): string[] {
  return descriptor.extra.find((e) => e.name === 'genre')?.options ?? [];
}

export function genreLabel(genre: string): string {
  const pt = GENRE_EN_TO_PT[genre];
  return pt ? `${genre} ${pc.dim(`(${pt})`)}` : genre;
}

export function resolveGenre(descriptor: CatalogDescriptor, input: string): string {
  const options = genreOptions(descriptor);
  if (options.length === 0) throw new CliError(`O catálogo "${descriptor.name}" não aceita filtro de gênero.`);
  const key = normalize(input);
  const match =
    options.find((o) => normalize(o) === key) ?? options.find((o) => normalize(o) === normalize(GENRE_PT[key] ?? ''));
  if (!match) {
    throw new CliError(`Gênero "${input}" não encontrado. Veja as opções com: kino generos ${descriptor.type === 'movie' ? 'filmes' : 'series'}`);
  }
  return match;
}

export function findListCatalog(ctx: Ctx, list: ListName, type: MediaType): CatalogDescriptor {
  const { catalogId, title } = LISTS[list];
  const descriptor = ctx.engine.addons.listCatalogs(type).find((c) => c.id === catalogId);
  if (!descriptor) {
    throw new CliError(`Nenhum addon instalado oferece "${title}" para ${typeLabel(type, true).toLowerCase()}.`);
  }
  return descriptor;
}

/** Extras de uma lista: `new` usa o ano (obrigatório no Cinemeta); as demais, o gênero opcional. */
export function listExtra(descriptor: CatalogDescriptor, list: ListName, options: { genre?: string; year?: string }): ExtraArgs {
  if (list === 'new') {
    const years = genreOptions(descriptor);
    const year = options.year ?? years[0] ?? String(new Date().getFullYear());
    if (years.length > 0 && !years.includes(year)) {
      throw new CliError(`Ano ${year} indisponível. Opções: ${years.slice(0, 10).join(', ')}…`);
    }
    return { genre: year };
  }
  return options.genre ? { genre: resolveGenre(descriptor, options.genre) } : {};
}

export async function fetchCatalog(ctx: Ctx, descriptor: CatalogDescriptor, extra: ExtraArgs): Promise<MetaPreview[]> {
  const page = await withSpinner(
    `Carregando ${descriptor.name}…`,
    ctx.engine.addons.getCatalog(descriptor.transportUrl, descriptor.type, descriptor.id, extra),
  );
  return page.metas;
}

export function printMetas(metas: MetaPreview[], startIndex = 1): void {
  const rows = metas.map((meta, i) => ({ meta, n: startIndex + i }));
  const lines = renderTable(rows, [
    { header: '#', width: 3, align: 'right', get: (r) => String(r.n) },
    { header: 'TÍTULO', width: 'flex', get: (r) => r.meta.name },
    { header: 'ANO', width: 9, get: (r) => r.meta.releaseInfo ?? '' },
    { header: 'NOTA', width: 4, align: 'right', get: (r) => r.meta.imdbRating ?? '' },
    { header: 'TIPO', width: 5, get: (r) => typeLabel(r.meta.type) },
    { header: 'ID', width: 11, get: (r) => r.meta.id },
  ]);
  console.log(lines.join('\n'));
}

export function metaChoice(meta: MetaPreview, showType: boolean): ChoiceItem<MetaPreview> {
  const year = meta.releaseInfo ? pc.dim(` (${meta.releaseInfo})`) : '';
  const rating = meta.imdbRating ? pc.yellow(` ★ ${meta.imdbRating}`) : '';
  const type = showType ? pc.dim(` · ${typeLabel(meta.type)}`) : '';
  const nameWidth = Math.max(20, columns() - 30);
  return {
    value: meta,
    name: `${fit(meta.name, nameWidth)}${year}${rating}${type}`,
    description: meta.description ? fit(oneLine(meta.description), columns() - 4) : undefined,
  };
}

const MORE = Symbol('more');

/**
 * Lista interativa de um catálogo com paginação ("Carregar mais") e abertura do título escolhido.
 * Retorna quando o usuário volta (Esc ou "Voltar").
 */
export async function browseCatalog(ctx: Ctx, descriptor: CatalogDescriptor, extra: ExtraArgs, title: string): Promise<void> {
  const metas = await fetchCatalog(ctx, descriptor, extra);
  let exhausted = metas.length === 0;
  let lastPick: MetaPreview | undefined;

  for (;;) {
    if (metas.length === 0) {
      notice(pc.yellow(`${title}: nenhum título neste catálogo.`));
      return;
    }
    const choices: Array<ChoiceItem<MetaPreview | typeof MORE | typeof BACK> | Separator> = metas.map((m) => metaChoice(m, false));
    if (!exhausted && descriptor.extra.some((e) => e.name === 'skip')) {
      choices.push(new Separator(), { value: MORE, name: pc.cyan('Carregar mais') });
    }
    choices.push({ value: BACK, name: pc.dim('← Voltar') });

    const picked = await choose(`${title} ${pc.dim(`· ${metas.length} títulos`)}`, choices, { default: lastPick });
    if (picked === BACK) return;
    if (picked === MORE) {
      const next = await fetchCatalog(ctx, descriptor, { ...extra, skip: metas.length });
      const known = new Set(metas.map((m) => m.id));
      const fresh = next.filter((m) => !known.has(m.id));
      if (fresh.length === 0) exhausted = true;
      metas.push(...fresh);
      lastPick = fresh[0];
      continue;
    }
    lastPick = picked;
    await openTitle(ctx, picked.type, picked.id);
  }
}
