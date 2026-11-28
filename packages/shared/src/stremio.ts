/**
 * Tipagens do protocolo de addons do Stremio.
 * Referência: https://github.com/Stremio/stremio-addon-sdk/tree/master/docs/api
 */

/** Tipos de conteúdo oficiais. Addons podem declarar tipos próprios, por isso aceitamos `string`. */
export type ContentType = 'movie' | 'series' | 'channel' | 'tv' | (string & {});

export type ResourceName = 'catalog' | 'meta' | 'stream' | 'subtitles' | 'addon_catalog' | (string & {});

/** Recurso declarado em forma estendida no manifest. */
export interface FullResourceDescriptor {
  name: ResourceName;
  types?: ContentType[];
  idPrefixes?: string[];
}

export type ResourceDescriptor = ResourceName | FullResourceDescriptor;

export interface ManifestExtraProperty {
  name: 'search' | 'genre' | 'skip' | (string & {});
  isRequired?: boolean;
  options?: string[];
  optionsLimit?: number;
}

export interface ManifestCatalog {
  type: ContentType;
  id: string;
  name?: string;
  /** Formato atual. */
  extra?: ManifestExtraProperty[];
  /** Formato legado: nomes de extras suportados. */
  extraSupported?: string[];
  /** Formato legado: nomes de extras obrigatórios. */
  extraRequired?: string[];
  /** Formato legado de gêneros. */
  genres?: string[];
}

export interface ManifestBehaviorHints {
  adult?: boolean;
  p2p?: boolean;
  configurable?: boolean;
  configurationRequired?: boolean;
}

export interface AddonManifest {
  id: string;
  version: string;
  name: string;
  description?: string;
  logo?: string;
  background?: string;
  contactEmail?: string;
  resources: ResourceDescriptor[];
  types: ContentType[];
  idPrefixes?: string[];
  catalogs: ManifestCatalog[];
  addonCatalogs?: ManifestCatalog[];
  behaviorHints?: ManifestBehaviorHints;
}

/** Parâmetros `extra` de uma requisição (ex.: `{ search: 'matrix', skip: '100' }`). */
export type ExtraArgs = Record<string, string | number | undefined>;

export type PosterShape = 'square' | 'poster' | 'landscape';

export interface MetaLink {
  name: string;
  category: string;
  url: string;
}

export interface MetaTrailer {
  source: string;
  type: 'Trailer' | 'Clip' | (string & {});
}

export interface MetaBehaviorHints {
  defaultVideoId?: string;
  hasScheduledVideos?: boolean;
}

/** Item resumido devolvido por catálogos. */
export interface MetaPreview {
  id: string;
  type: ContentType;
  name: string;
  poster?: string;
  posterShape?: PosterShape;
  background?: string;
  logo?: string;
  description?: string;
  releaseInfo?: string;
  imdbRating?: string;
  genres?: string[];
  links?: MetaLink[];
  trailers?: MetaTrailer[];
  behaviorHints?: MetaBehaviorHints;
}

/** Episódio ou vídeo pertencente a um meta. */
export interface MetaVideo {
  id: string;
  title?: string;
  /** Alguns addons (ex.: Cinemeta) usam `name` em vez de `title`. */
  name?: string;
  released?: string;
  thumbnail?: string;
  overview?: string;
  description?: string;
  season?: number;
  episode?: number;
  /** Legado do Cinemeta. */
  number?: number;
  available?: boolean;
  streams?: Stream[];
  trailers?: Stream[];
}

export interface MetaDetail extends MetaPreview {
  director?: string[];
  cast?: string[];
  writer?: string[];
  imdb_id?: string;
  released?: string;
  runtime?: string;
  language?: string;
  country?: string;
  awards?: string;
  website?: string;
  year?: string;
  videos?: MetaVideo[];
}

export interface StreamProxyHeaders {
  request?: Record<string, string>;
  response?: Record<string, string>;
}

export interface StreamBehaviorHints {
  /** Agrupa streams equivalentes para reprodução contínua de episódios. */
  bingeGroup?: string;
  notWebReady?: boolean;
  countryWhitelist?: string[];
  proxyHeaders?: StreamProxyHeaders;
  videoHash?: string;
  videoSize?: number;
  filename?: string;
}

export interface Subtitle {
  id: string;
  url: string;
  /** Código ISO 639-2 (ex.: `por`, `eng`). */
  lang: string;
  label?: string;
}

/**
 * Fonte de reprodução. Exatamente uma das formas de origem deve estar presente:
 * `url`, `ytId`, `infoHash` ou `externalUrl`.
 */
export interface Stream {
  url?: string;
  ytId?: string;
  infoHash?: string;
  fileIdx?: number;
  externalUrl?: string;
  /** Nome curto (geralmente o addon/qualidade). */
  name?: string;
  /** Formato legado de `name`. */
  title?: string;
  description?: string;
  /** Fontes extras de peers: `tracker:<url>` ou `dht:<infoHash>`. */
  sources?: string[];
  subtitles?: Subtitle[];
  behaviorHints?: StreamBehaviorHints;
}

/** Respostas dos endpoints. `cacheMaxAge`/`staleRevalidate`/`staleError` em segundos. */
export interface CacheHints {
  cacheMaxAge?: number;
  staleRevalidate?: number;
  staleError?: number;
}

export interface CatalogResponse extends CacheHints {
  metas: MetaPreview[];
}

export interface MetaResponse extends CacheHints {
  meta: MetaDetail;
}

export interface StreamResponse extends CacheHints {
  streams: Stream[];
}

export interface SubtitlesResponse extends CacheHints {
  subtitles: Subtitle[];
}

/** Classificação da origem de um stream. */
export type StreamSourceKind = 'http' | 'torrent' | 'youtube' | 'external';

export function getStreamSourceKind(stream: Stream): StreamSourceKind | null {
  if (typeof stream.url === 'string' && stream.url.length > 0) return 'http';
  if (typeof stream.infoHash === 'string' && stream.infoHash.length > 0) return 'torrent';
  if (typeof stream.ytId === 'string' && stream.ytId.length > 0) return 'youtube';
  if (typeof stream.externalUrl === 'string' && stream.externalUrl.length > 0) return 'external';
  return null;
}
