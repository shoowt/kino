import {
  getStreamSourceKind,
  sortVideos,
  type CatalogDescriptor,
  type InstalledAddon,
  type MediaTrack,
  type MetaDetail,
  type MetaPreview,
  type Stream,
} from '@kino/shared';
import type { AddonView, CatalogList, Episode, Season, Source, TitleCard, TitlePage, Track } from '../api.js';

/** Converte os dados dos addons, que variam bastante, no que a interface mostra. */

const text = (value: unknown): string => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.map(text).filter(Boolean) : []);

function image(value: unknown): string | null {
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : null;
}

export function toCard(meta: MetaPreview): TitleCard {
  const extra = meta as MetaPreview & { year?: unknown; genre?: unknown; posterShape?: unknown };
  const genres = strings(meta.genres);
  return {
    id: meta.id,
    type: meta.type,
    name: text(meta.name) || meta.id,
    poster: image(meta.poster),
    logo: extra.posterShape === 'square' || extra.posterShape === 'landscape',
    background: image(meta.background),
    text: text(meta.description),
    // O Cinemeta manda "2019-" para séries em andamento.
    year: (text(meta.releaseInfo) || text(extra.year)).replace(/[–-]$/, ''),
    rating: text(meta.imdbRating) || null,
    genres: genres.length > 0 ? genres : strings(extra.genre),
  };
}

/** Dia/mês/ano. O Node do Android não traz os formatos de cada idioma. */
const day = (date: Date): string => [date.getDate(), date.getMonth() + 1, date.getFullYear()].map((n) => String(n).padStart(2, '0')).join('/');

export function toPage(meta: MetaDetail): TitlePage {
  // Num canal ao vivo, os vídeos são a programação: quem toca é o próprio canal.
  const live = meta.type !== 'series' && Boolean(meta.behaviorHints?.defaultVideoId);
  const videos = live ? [] : sortVideos(meta.videos ?? []);
  const seasons: Season[] = [];
  if (meta.type === 'series' || videos.length > 1) {
    for (const video of videos) {
      const number = video.season ?? 0;
      let season = seasons.find((s) => s.number === number);
      if (!season) seasons.push((season = { number, episodes: [] }));
      const released = video.released ? Date.parse(video.released) : Number.NaN;
      const episode = video.episode ?? video.number ?? null;
      season.episodes.push({
        id: video.id,
        number: episode,
        name: text(video.title) || text(video.name) || (episode === null ? 'Vídeo' : `Episódio ${episode}`),
        image: image(video.thumbnail),
        upcoming: released > Date.now() ? day(new Date(released)) : null,
      } satisfies Episode);
    }
  }
  return {
    ...toCard(meta),
    runtime: text(meta.runtime) || null,
    cast: strings(meta.cast),
    director: strings(meta.director),
    videoId: meta.behaviorHints?.defaultVideoId ?? meta.id,
    seasons,
  };
}

const CINEMETA_LISTS: Record<string, string> = { top: 'Populares', imdbRating: 'Mais bem avaliados', year: 'Lançamentos' };

export function toList(catalog: CatalogDescriptor): CatalogList | null {
  const genre = catalog.extra.find((e) => e.name === 'genre');
  const options = genre?.options?.filter((o): o is string => typeof o === 'string') ?? [];
  const required = catalog.extra.filter((e) => e.isRequired);
  // Só dá para abrir se o que ele exige é uma opção da lista.
  if (required.some((e) => e.name !== 'genre') || (required.length > 0 && options.length === 0)) return null;
  const known = catalog.addonId === 'com.linvo.cinemeta' ? CINEMETA_LISTS[catalog.id] : undefined;
  return {
    key: `${catalog.transportUrl}|${catalog.id}`,
    name: known ?? `${text(catalog.name)}, ${catalog.addonName}`,
    options,
    filter: options.length > 0 && options.every((o) => /^\d{4}$/.test(o)) ? 'year' : 'genre',
    required: required.length > 0,
    paged: catalog.extra.some((e) => e.name === 'skip'),
  };
}

function quality(label: string): string {
  if (/\b(2160p?|4k|uhd)\b/i.test(label)) return '4K';
  const match = /\b(1440|1080|720|576|480|360)[pi]?\b/i.exec(label);
  return match ? `${match[1]}p` : '';
}

function size(label: string, bytes: number | undefined): string {
  const match = /(\d+(?:[.,]\d+)?)\s*(GB|GiB|MB|MiB)\b/i.exec(label);
  if (match) return `${match[1]!.replace('.', ',')} ${match[2]!.toUpperCase().replace('IB', 'B')}`;
  if (!bytes || bytes <= 0) return '';
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(1).replace('.', ',')} GB` : `${Math.round(bytes / 1024 ** 2)} MB`;
}

function speed(label: string, kind: ReturnType<typeof getStreamSourceKind>): string {
  if (kind === 'youtube') return 'YouTube';
  if (kind === 'external') return 'Outro site';
  if (kind !== 'torrent') return 'Direta';
  const match = /(?:👤|👥|seed(?:er)?s?\s*:?)\s*(\d+)/iu.exec(label);
  if (!match) return 'Torrent';
  const seeds = Number(match[1]);
  return seeds >= 20 ? 'Rápida' : seeds >= 5 ? 'Média' : 'Lenta';
}

export function toSource(stream: Stream, id: string, addon: string): Source {
  const kind = getStreamSourceKind(stream);
  const body = stream.description ?? stream.title ?? '';
  const label = `${stream.name ?? ''} ${body} ${stream.behaviorHints?.filename ?? ''}`;
  return {
    id,
    quality: quality(label) || text(stream.name).slice(0, 24) || 'Vídeo',
    size: size(body, stream.behaviorHints?.videoSize),
    speed: speed(label, kind),
    details: text(body.split('\n')[0]) || text(stream.behaviorHints?.filename) || text(stream.name),
    addon,
    playable: kind !== null && kind !== 'external',
  };
}

const PROVIDES: Record<string, string> = { catalog: 'catálogos', meta: 'fichas', stream: 'fontes', subtitles: 'legendas' };

export function toAddon(addon: InstalledAddon): AddonView {
  const { manifest } = addon;
  const names = manifest.resources.map((r) => PROVIDES[typeof r === 'string' ? r : r.name]);
  return {
    url: addon.transportUrl,
    name: text(manifest.name),
    version: text(manifest.version),
    description: text(manifest.description),
    logo: image((manifest as { logo?: unknown }).logo),
    provides: [...new Set(names.filter((n): n is string => Boolean(n)))],
    fixed: addon.protected,
  };
}

const LANGS: Record<string, string> = {
  por: 'Português', pt: 'Português', pob: 'Português do Brasil', 'pt-br': 'Português do Brasil',
  eng: 'Inglês', en: 'Inglês', spa: 'Espanhol', es: 'Espanhol', fre: 'Francês', fra: 'Francês', fr: 'Francês',
  ger: 'Alemão', deu: 'Alemão', de: 'Alemão', ita: 'Italiano', it: 'Italiano', jpn: 'Japonês', ja: 'Japonês',
  kor: 'Coreano', ko: 'Coreano', chi: 'Chinês', zho: 'Chinês', zh: 'Chinês', rus: 'Russo', ru: 'Russo',
};

export function toTracks(tracks: MediaTrack[]): Track[] {
  const seen = new Map<string, number>();
  return tracks.map((track) => {
    const code = track.lang?.toLowerCase() ?? '';
    const lang = code ? (LANGS[code] ?? code.toUpperCase()) : '';
    const title = track.title && track.title.toLowerCase() !== code ? text(track.title) : '';
    const base = lang && title && !title.toLowerCase().includes(lang.toLowerCase()) ? `${lang} (${title})` : title || lang || `Faixa ${track.id}`;
    const times = (seen.get(base) ?? 0) + 1;
    seen.set(base, times);
    return { id: track.id, label: times > 1 ? `${base} ${times}` : base };
  });
}
