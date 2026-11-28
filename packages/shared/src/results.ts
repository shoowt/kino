import type { CatalogDescriptor } from './addon.js';
import type { MetaPreview, Stream, Subtitle } from './stremio.js';

/** Resultados agregados de vários addons. */

export interface AddonError {
  addonId: string;
  addonName: string;
  message: string;
}

export interface CatalogPage {
  descriptor: CatalogDescriptor;
  metas: MetaPreview[];
}

export interface SearchResultGroup {
  descriptor: CatalogDescriptor;
  metas: MetaPreview[];
}

export interface SearchResult {
  groups: SearchResultGroup[];
  errors: AddonError[];
}

export interface StreamGroup {
  addonId: string;
  addonName: string;
  streams: Stream[];
}

export interface StreamsResult {
  groups: StreamGroup[];
  errors: AddonError[];
}

export interface SubtitlesResult {
  subtitles: Array<Subtitle & { addonId: string }>;
  errors: AddonError[];
}
