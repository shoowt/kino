import {
  getStreamSourceKind,
  sortVideos,
  type MetaDetail,
  type MetaVideo,
  type Stream,
  type StreamSourceKind,
} from '@kino/shared';
import pc from 'picocolors';
import { CliError, type Ctx } from '../context.js';
import { BACK, choose, notice, Separator, type ChoiceItem } from '../ui/prompt.js';
import { columns, fit, oneLine, withSpinner, wrap } from '../ui/term.js';
import { runPlayer } from './player.js';

export interface OpenOptions {
  season?: number;
  episode?: number;
}

export async function loadMeta(ctx: Ctx, type: string, id: string): Promise<MetaDetail> {
  const meta = await withSpinner('Carregando detalhes…', ctx.engine.addons.getMeta(type, id));
  if (!meta) throw new CliError(`Nenhum addon encontrou "${id}" (${type}).`);
  return meta;
}

/** Bloco de detalhes do título (nome, nota, elenco, sinopse). */
export function metaHeaderLines(meta: MetaDetail, maxDescriptionLines = 4): string[] {
  const width = Math.min(columns() - 2, 100);
  const year = meta.releaseInfo ?? meta.year;
  const facts = [
    meta.imdbRating ? pc.yellow(`★ ${meta.imdbRating}`) : null,
    meta.runtime,
    meta.genres?.slice(0, 4).join(', '),
    meta.type === 'series' ? 'série' : 'filme',
  ].filter(Boolean);

  const lines = [`${pc.bold(meta.name)}${year ? pc.dim(`  (${year})`) : ''}`, facts.join(pc.dim(' · '))];
  if (meta.director?.length) lines.push(`${pc.dim('Direção')}  ${fit(meta.director.join(', '), width - 9)}`);
  if (meta.cast?.length) lines.push(`${pc.dim('Elenco ')}  ${fit(meta.cast.slice(0, 5).join(', '), width - 9)}`);
  if (meta.description) {
    const description = wrap(meta.description, width);
    const shown = description.slice(0, maxDescriptionLines);
    if (description.length > maxDescriptionLines && shown.length > 0) {
      shown[shown.length - 1] = `${shown[shown.length - 1]} …`;
    }
    lines.push('', ...shown.map((l) => pc.dim(l)));
  }
  return lines;
}

export function printMetaHeader(meta: MetaDetail): void {
  console.log(['', ...metaHeaderLines(meta, Number.POSITIVE_INFINITY), ''].join('\n'));
}

function episodeNumber(video: MetaVideo): number | undefined {
  return video.episode ?? video.number;
}

function episodeTitle(video: MetaVideo): string {
  return video.title ?? video.name ?? `Episódio ${episodeNumber(video) ?? ''}`.trim();
}

export function episodeCode(video: MetaVideo): string {
  const s = video.season;
  const e = episodeNumber(video);
  if (s === undefined || e === undefined) return '';
  return `S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}`;
}

/**
 * Tela de um título: cabeçalho com metadados e, para séries, navegação temporada → episódio.
 * Com `season`/`episode`, vai direto às fontes do episódio.
 */
export async function openTitle(ctx: Ctx, type: string, id: string, options: OpenOptions = {}): Promise<void> {
  const meta = await loadMeta(ctx, type, id);
  const header = metaHeaderLines(meta);

  // Num canal ao vivo, os vídeos são a programação: quem toca é o próprio canal.
  const live = meta.type !== 'series' && Boolean(meta.behaviorHints?.defaultVideoId);
  const videos = live ? [] : sortVideos(meta.videos ?? []);
  const isSeries = meta.type === 'series' || videos.length > 1;
  if (!isSeries) {
    await chooseStream(ctx, meta, meta.behaviorHints?.defaultVideoId ?? meta.id, 'Fontes', header);
    return;
  }
  if (videos.length === 0) {
    notice(pc.yellow(`${meta.name}: o addon não listou episódios para este título.`));
    return;
  }

  if (options.season !== undefined) {
    const target = videos.find((v) => v.season === options.season && episodeNumber(v) === (options.episode ?? 1));
    if (!target) throw new CliError(`Episódio T${options.season}E${options.episode ?? 1} não encontrado.`);
    await chooseStream(ctx, meta, target.id, `${episodeCode(target)} · ${episodeTitle(target)}`, header);
  }

  await browseEpisodes(ctx, meta, videos, header);
}

async function browseEpisodes(ctx: Ctx, meta: MetaDetail, videos: MetaVideo[], header: string[]): Promise<void> {
  const seasons = [...new Set(videos.map((v) => v.season ?? 0))].sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));
  let season: number | undefined = seasons.length === 1 ? seasons[0] : undefined;
  let lastEpisode: string | undefined;

  for (;;) {
    if (season === undefined) {
      const picked = await choose(
        `${meta.name} ${pc.dim('· temporadas')}`,
        [
          ...seasons.map((s) => ({
            value: s,
            name: `${s === 0 ? 'Especiais' : `Temporada ${s}`} ${pc.dim(`· ${videos.filter((v) => (v.season ?? 0) === s).length} episódios`)}`,
          })),
          { value: -1, name: pc.dim('← Voltar') },
        ],
        { header },
      );
      if (picked === BACK || picked === -1) return;
      season = picked;
    }

    const now = Date.now();
    const episodes = videos.filter((v) => (v.season ?? 0) === season);
    const titleWidth = Math.max(20, columns() - 24);
    const choices: Array<ChoiceItem<string> | Separator> = episodes.map((v) => {
      const released = v.released ? Date.parse(v.released) : NaN;
      const upcoming = Number.isFinite(released) && released > now;
      const date = Number.isFinite(released) ? new Date(released).toLocaleDateString('pt-BR') : '';
      return {
        value: v.id,
        name: `${pc.dim(String(episodeNumber(v) ?? '').padStart(2, ' '))}  ${fit(episodeTitle(v), titleWidth)}${upcoming ? pc.yellow(`  estreia ${date}`) : ''}`,
        description: v.overview ?? v.description ? fit(oneLine(v.overview ?? v.description), columns() - 4) : undefined,
      };
    });
    choices.push({ value: '__back', name: pc.dim('← Voltar') });

    const picked = await choose(season === 0 ? 'Especiais' : `Temporada ${season}`, choices, {
      default: lastEpisode,
      header,
    });
    if (picked === BACK || picked === '__back') {
      if (seasons.length === 1) return;
      season = undefined;
      continue;
    }
    const video = episodes.find((v) => v.id === picked);
    if (!video) continue;
    await chooseStream(ctx, meta, video.id, `${episodeCode(video)} · ${episodeTitle(video)}`, header);

    // Após assistir (inclusive com "próximo episódio" no player), posiciona no último episódio tocado.
    const current = ctx.engine.playback.current;
    const resumeId = current?.metaId === meta.id ? current.videoId : video.id;
    const resumeVideo = videos.find((v) => v.id === resumeId);
    lastEpisode = resumeId;
    if (resumeVideo && (resumeVideo.season ?? 0) !== season) season = resumeVideo.season ?? 0;
  }
}

const KIND_LABEL: Record<StreamSourceKind, string> = {
  torrent: 'torrent',
  http: 'direto',
  youtube: 'youtube',
  external: 'link externo',
};

function streamChoice(stream: Stream, addonName: string): ChoiceItem<Stream> {
  const kind = getStreamSourceKind(stream);
  const playable = kind !== null && kind !== 'external';
  const name = oneLine(stream.name) || addonName;
  const details = oneLine(stream.description ?? stream.title);
  const tag = kind ? pc.dim(`[${KIND_LABEL[kind]}]`) : '';
  const nameWidth = 24;
  const detailWidth = Math.max(10, columns() - nameWidth - 20);
  return {
    value: stream,
    name: `${pc.bold(fit(name, nameWidth))}  ${fit(details, detailWidth)} ${tag}`,
    description: details.length > detailWidth ? fit(details, columns() * 2) : undefined,
    disabled: playable ? false : 'abre no navegador',
  };
}

/** Lista as fontes de um vídeo e toca a escolhida; volta à lista ao sair do player. */
export async function chooseStream(
  ctx: Ctx,
  meta: MetaDetail,
  videoId: string,
  label: string,
  header: string[],
): Promise<void> {
  let result = await withSpinner('Buscando fontes nos addons…', ctx.engine.addons.getStreams(meta.type, videoId));
  let lastPick: Stream | undefined;

  for (;;) {
    const total = result.groups.reduce((n, g) => n + g.streams.length, 0);
    if (total === 0) {
      notice(`${pc.yellow(`${label}: nenhuma fonte encontrada.`)}${pc.dim(' Instale addons de streams: kino addons add <url>')}`);
      for (const err of result.errors) notice(pc.dim(`  ${err.addonName}: ${err.message}`));
      return;
    }

    const choices: Array<ChoiceItem<Stream | 'refresh' | 'back'> | Separator> = [];
    const addonOf = new Map<Stream, string>();
    for (const group of result.groups) {
      choices.push(new Separator(pc.cyan(`── ${group.addonName} (${group.streams.length})`)));
      for (const stream of group.streams) {
        addonOf.set(stream, group.addonId);
        choices.push(streamChoice(stream, group.addonName));
      }
    }
    choices.push(new Separator(' '), { value: 'refresh', name: pc.dim('↻ Atualizar fontes') }, { value: 'back', name: pc.dim('← Voltar') });

    const picked = await choose(`${label} ${pc.dim(`· ${total} fontes`)}`, choices, { default: lastPick, header });
    if (picked === BACK || picked === 'back') return;
    if (picked === 'refresh') {
      result = await withSpinner('Buscando fontes nos addons…', ctx.engine.addons.getStreams(meta.type, videoId));
      continue;
    }
    lastPick = picked;
    const outcome = await runPlayer(ctx, {
      stream: picked,
      type: meta.type,
      metaId: meta.id,
      videoId,
      title: meta.name,
      addonId: addonOf.get(picked),
    });
    if (outcome === 'next-episode') return;
  }
}
