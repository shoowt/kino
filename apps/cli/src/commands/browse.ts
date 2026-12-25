import type { MetaPreview } from '@kino/shared';
import pc from 'picocolors';
import { CliError, type Ctx } from '../context.js';
import {
  LISTS,
  browseCatalog,
  fetchCatalog,
  findListCatalog,
  genreLabel,
  genreOptions,
  listExtra,
  metaChoice,
  printMetas,
  typeLabel,
  type ListName,
  type MediaType,
} from '../flows/catalogs.js';
import { isLink, openLink } from '../flows/links.js';
import { loadMeta, openTitle, printMetaHeader, type OpenOptions } from '../flows/title.js';
import { BACK, choose, notice, Separator, type ChoiceItem } from '../ui/prompt.js';
import { isInteractive, withSpinner } from '../ui/term.js';

export interface ListOptions {
  type?: MediaType;
  genre?: string;
  year?: string;
  limit: number;
}

function shouldPrint(ctx: Ctx): boolean {
  return ctx.flags.list || ctx.flags.json || !isInteractive;
}

async function askType(): Promise<MediaType | undefined> {
  const picked = await choose('Filmes ou séries?', [
    { value: 'movie' as const, name: 'Filmes' },
    { value: 'series' as const, name: 'Séries' },
  ]);
  return picked === BACK ? undefined : picked;
}

/** `kino popular | rated | new` */
export async function showList(ctx: Ctx, list: ListName, options: ListOptions): Promise<void> {
  if (shouldPrint(ctx)) {
    const types: MediaType[] = options.type ? [options.type] : ['movie', 'series'];
    const output: Record<string, MetaPreview[]> = {};
    for (const type of types) {
      const descriptor = findListCatalog(ctx, list, type);
      const metas = (await fetchCatalog(ctx, descriptor, listExtra(descriptor, list, options))).slice(0, options.limit);
      output[type] = metas;
      if (!ctx.flags.json) {
        const genre = options.genre ? ` · ${options.genre}` : list === 'new' ? ` · ${listExtra(descriptor, list, options).genre}` : '';
        console.log(`\n${pc.bold(`${LISTS[list].title} · ${typeLabel(type, true)}${genre}`)} ${pc.dim(`(${descriptor.addonName})`)}`);
        printMetas(metas);
      }
    }
    if (ctx.flags.json) console.log(JSON.stringify(options.type ? output[options.type] : output, null, 2));
    return;
  }

  const type = options.type ?? (await askType());
  if (!type) return;
  const descriptor = findListCatalog(ctx, list, type);
  const extra = listExtra(descriptor, list, options);
  const suffix = list === 'new' ? ` ${extra.genre}` : options.genre ? ` · ${extra.genre}` : '';
  await browseCatalog(ctx, descriptor, extra, `${LISTS[list].title} · ${typeLabel(type, true)}${suffix}`);
}

/** `kino generos [filmes|series]` */
export function showGenres(ctx: Ctx, type: MediaType | undefined): void {
  const descriptor = findListCatalog(ctx, 'popular', type ?? 'movie');
  const genres = genreOptions(descriptor);
  if (ctx.flags.json) {
    console.log(JSON.stringify(genres));
    return;
  }
  console.log(pc.bold(`Gêneros · ${typeLabel(descriptor.type, true)}`));
  console.log(genres.map((g) => `  ${genreLabel(g)}`).join('\n'));
  console.log(pc.dim('\nUse em inglês ou português: kino popular filmes -g terror'));
}

/** `kino search <termo>` */
export async function search(ctx: Ctx, query: string, options: { type?: MediaType; limit: number }): Promise<void> {
  const result = await withSpinner(`Buscando "${query}"…`, ctx.engine.addons.search(query, options.type));
  const groups = result.groups;

  if (shouldPrint(ctx)) {
    if (ctx.flags.json) {
      console.log(JSON.stringify(groups.flatMap((g) => g.metas.slice(0, options.limit)), null, 2));
      return;
    }
    if (groups.length === 0) console.log(pc.dim(`Nada encontrado para "${query}".`));
    for (const group of groups) {
      console.log(`\n${pc.bold(typeLabel(group.descriptor.type, true))} ${pc.dim(`(${group.descriptor.addonName})`)}`);
      printMetas(group.metas.slice(0, options.limit));
    }
    return;
  }

  if (groups.length === 0) {
    notice(pc.yellow(`Nada encontrado para "${query}".`));
    return;
  }
  let last: MetaPreview | undefined;
  for (;;) {
    const choices: Array<ChoiceItem<MetaPreview | 'back'> | Separator> = [];
    for (const group of groups) {
      choices.push(new Separator(pc.cyan(`── ${typeLabel(group.descriptor.type, true)}`)));
      choices.push(...group.metas.slice(0, options.limit).map((m) => metaChoice(m, false)));
    }
    choices.push(new Separator(' '), { value: 'back', name: pc.dim('← Voltar') });
    const picked = await choose(`Resultados para "${query}"`, choices, { default: last });
    if (picked === BACK || picked === 'back') return;
    last = picked;
    await openTitle(ctx, picked.type, picked.id);
  }
}

const IMDB_ID = /^(tt\d+)(?::(\d+):(\d+))?$/;

/** `kino play <id|termo>`: com id vai direto ao título; com texto, usa o primeiro resultado da busca. */
export async function play(ctx: Ctx, target: string, options: OpenOptions & { type?: MediaType }): Promise<void> {
  if (!isInteractive) throw new CliError('kino play precisa de um terminal interativo.');
  if (isLink(target)) {
    await openLink(ctx, target);
    return;
  }
  const match = IMDB_ID.exec(target);
  if (match?.[1]) {
    const season = options.season ?? (match[2] ? Number(match[2]) : undefined);
    const episode = options.episode ?? (match[3] ? Number(match[3]) : undefined);
    const type = options.type ?? (season !== undefined ? 'series' : await detectType(ctx, match[1]));
    await openTitle(ctx, type, match[1], { season, episode });
    return;
  }
  const result = await withSpinner(`Buscando "${target}"…`, ctx.engine.addons.search(target, options.type));
  const first = result.groups[0]?.metas[0];
  if (!first) throw new CliError(`Nada encontrado para "${target}".`);
  await openTitle(ctx, first.type, first.id, options);
}

/** Ids do IMDb não dizem o tipo: tenta filme e depois série. */
async function detectType(ctx: Ctx, id: string): Promise<MediaType> {
  const [movie, series] = await withSpinner(
    'Identificando título…',
    Promise.all([ctx.engine.addons.getMeta('movie', id), ctx.engine.addons.getMeta('series', id)]),
  );
  if (series && (series.videos?.length ?? 0) > 0) return 'series';
  if (movie) return 'movie';
  if (series) return 'series';
  throw new CliError(`Nenhum addon encontrou "${id}".`);
}

/** `kino info <id>` */
export async function info(ctx: Ctx, id: string, type: MediaType | undefined): Promise<void> {
  const resolved = type ?? (await detectType(ctx, id));
  const meta = await loadMeta(ctx, resolved, id);
  if (ctx.flags.json) {
    console.log(JSON.stringify(meta, null, 2));
    return;
  }
  printMetaHeader(meta);
  if (meta.type === 'series' && meta.videos?.length) {
    const seasons = new Map<number, number>();
    for (const v of meta.videos) seasons.set(v.season ?? 0, (seasons.get(v.season ?? 0) ?? 0) + 1);
    const summary = [...seasons.entries()]
      .filter(([s]) => s > 0)
      .sort((a, b) => a[0] - b[0])
      .map(([s, n]) => `T${s}: ${n} eps`)
      .join(' · ');
    console.log(pc.dim(summary));
  }
  console.log(pc.dim(`Assistir: kino play ${meta.id}${meta.type === 'series' ? ' -s 1 -e 1' : ''}`));
}

/** `kino catalogos` e `kino catalogo <n>`: catálogos de todos os addons. */
export async function catalogs(ctx: Ctx, index: string | undefined, options: { genre?: string; limit: number }): Promise<void> {
  const all = ctx.engine.addons.listCatalogs().filter((c) => !c.requiresExtra);
  if (index === undefined) {
    if (ctx.flags.json) {
      console.log(JSON.stringify(all, null, 2));
      return;
    }
    if (!shouldPrint(ctx)) {
      const picked = await choose(
        'Catálogos dos addons',
        all.map((c, i) => ({
          value: i,
          name: `${c.name} ${pc.dim(`· ${typeLabel(c.type, true)} · ${c.addonName}`)}`,
        })),
      );
      if (picked === BACK) return;
      const descriptor = all[picked];
      if (descriptor) await browseCatalog(ctx, descriptor, {}, `${descriptor.name} · ${typeLabel(descriptor.type, true)}`);
      return;
    }
    all.forEach((c, i) => console.log(`${pc.dim(String(i + 1).padStart(3))}  ${c.name} ${pc.dim(`· ${typeLabel(c.type, true)} · ${c.addonName}`)}`));
    console.log(pc.dim('\nAbra um catálogo com: kino catalogo <número>'));
    return;
  }

  const descriptor = all[Number(index) - 1];
  if (!descriptor) throw new CliError(`Catálogo ${index} não existe. Veja a lista com: kino catalogos`);
  const extra = options.genre ? { genre: options.genre } : {};
  if (shouldPrint(ctx)) {
    const metas = (await fetchCatalog(ctx, descriptor, extra)).slice(0, options.limit);
    if (ctx.flags.json) console.log(JSON.stringify(metas, null, 2));
    else printMetas(metas);
    return;
  }
  await browseCatalog(ctx, descriptor, extra, `${descriptor.name} · ${typeLabel(descriptor.type, true)}`);
}
