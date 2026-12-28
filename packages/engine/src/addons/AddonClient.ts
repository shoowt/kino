import {
  buildResourceUrl,
  normalizeManifestUrl,
  validateManifest,
  type AddonManifest,
  type CacheHints,
  type CatalogResponse,
  type ContentType,
  type ExtraArgs,
  type MetaResponse,
  type StreamResponse,
  type SubtitlesResponse,
} from '@kino/shared';
import { TtlCache } from '../util/TtlCache.js';

export class AddonRequestError extends Error {
  constructor(
    message: string,
    readonly url: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = 'AddonRequestError';
  }
}

/** TTL padrão quando o addon não informa `cacheMaxAge`. */
const DEFAULT_TTL_MS: Record<string, number> = {
  manifest: 10 * 60_000,
  catalog: 10 * 60_000,
  meta: 30 * 60_000,
  stream: 2 * 60_000,
  subtitles: 10 * 60_000,
};

/** Limite superior para respeitar `cacheMaxAge` de addons (evita cache "eterno" em memória). */
const MAX_TTL_MS = 6 * 60 * 60_000;

export interface AddonClientOptions {
  timeoutMs: number;
  userAgent?: string;
}

/** Cliente HTTP dos endpoints padrão do protocolo de addons do Stremio. */
export class AddonClient {
  private readonly cache = new TtlCache<unknown>(1000);
  private readonly inflight = new Map<string, Promise<unknown>>();

  constructor(private readonly options: AddonClientOptions) {}

  async fetchManifest(inputUrl: string): Promise<{ transportUrl: string; manifest: AddonManifest }> {
    const transportUrl = normalizeManifestUrl(inputUrl);
    const data = await this.getJson<unknown>(transportUrl, 'manifest', false);
    const validation = validateManifest(data);
    if (!validation.ok) {
      throw new AddonRequestError(`Manifest inválido: ${validation.errors.join(' ')}`, transportUrl, null);
    }
    return { transportUrl, manifest: data as AddonManifest };
  }

  async getCatalog(transportUrl: string, type: ContentType, id: string, extra?: ExtraArgs): Promise<CatalogResponse> {
    const url = buildResourceUrl(transportUrl, 'catalog', type, id, extra);
    const data = await this.getJson<Partial<CatalogResponse>>(url, 'catalog');
    return { ...data, metas: Array.isArray(data.metas) ? data.metas : [] };
  }

  async getMeta(transportUrl: string, type: ContentType, id: string): Promise<MetaResponse | null> {
    const url = buildResourceUrl(transportUrl, 'meta', type, id);
    const data = await this.getJson<Partial<MetaResponse>>(url, 'meta');
    if (!data.meta || typeof data.meta !== 'object') return null;
    return data as MetaResponse;
  }

  async getStreams(transportUrl: string, type: ContentType, id: string): Promise<StreamResponse> {
    const url = buildResourceUrl(transportUrl, 'stream', type, id);
    const data = await this.getJson<Partial<StreamResponse>>(url, 'stream');
    return { ...data, streams: Array.isArray(data.streams) ? data.streams : [] };
  }

  async getSubtitles(transportUrl: string, type: ContentType, id: string, extra?: ExtraArgs): Promise<SubtitlesResponse> {
    const url = buildResourceUrl(transportUrl, 'subtitles', type, id, extra);
    const data = await this.getJson<Partial<SubtitlesResponse>>(url, 'subtitles');
    return { ...data, subtitles: Array.isArray(data.subtitles) ? data.subtitles : [] };
  }

  /** Invalida o cache de um addon (ex.: após reinstalar/atualizar). */
  invalidate(transportUrl: string): void {
    const base = transportUrl.replace(/\/manifest\.json$/, '');
    this.cache.deleteWhere((key) => key.startsWith(base));
  }

  private async getJson<T>(url: string, kind: string, useCache = true): Promise<T> {
    if (useCache) {
      const cached = this.cache.get(url);
      if (cached !== undefined) return cached as T;
    }
    const pending = this.inflight.get(url);
    if (pending) return pending as Promise<T>;

    const request = this.request<T>(url, kind, useCache).finally(() => this.inflight.delete(url));
    this.inflight.set(url, request);
    return request;
  }

  private async request<T>(url: string, kind: string, useCache: boolean): Promise<T> {
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': this.options.userAgent ?? 'Kino/0.1',
        },
        // Para achar as fontes, muitos addons consultam vários sites na hora, e passam fácil de 15 segundos.
        signal: AbortSignal.timeout(kind === 'stream' ? this.options.timeoutMs * 2 : this.options.timeoutMs),
        redirect: 'follow',
      });
    } catch (err) {
      const reason = err instanceof Error && err.name === 'TimeoutError' ? 'tempo esgotado' : (err as Error).message;
      throw new AddonRequestError(`Falha ao acessar addon (${reason}).`, url, null);
    }

    if (response.status === 404) {
      throw new AddonRequestError('Recurso não encontrado no addon.', url, 404);
    }
    if (!response.ok) {
      throw new AddonRequestError(`Addon respondeu HTTP ${response.status}.`, url, response.status);
    }

    let data: T;
    try {
      data = (await response.json()) as T;
    } catch {
      throw new AddonRequestError('Addon retornou JSON inválido.', url, response.status);
    }
    if (typeof data !== 'object' || data === null) {
      throw new AddonRequestError('Addon retornou resposta vazia.', url, response.status);
    }

    if (useCache) {
      const hints = data as CacheHints;
      const ttl =
        typeof hints.cacheMaxAge === 'number' && hints.cacheMaxAge >= 0
          ? Math.min(hints.cacheMaxAge * 1000, MAX_TTL_MS)
          : (DEFAULT_TTL_MS[kind] ?? 60_000);
      this.cache.set(url, data, ttl);
    }
    return data;
  }
}
