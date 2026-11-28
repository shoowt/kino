import {
  CINEMETA_MANIFEST_URL,
  addonSupportsResource,
  normalizeManifestUrl,
  toCatalogDescriptors,
  type AddonError,
  type CatalogDescriptor,
  type CatalogPage,
  type ContentType,
  type ExtraArgs,
  type InstalledAddon,
  type MetaDetail,
  type SearchResult,
  type StreamsResult,
  type SubtitlesResult,
} from '@kino/shared';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { createLogger, errorMessage } from '../util/logger.js';
import { AddonClient, AddonRequestError } from './AddonClient.js';
import type { AddonStore } from './AddonStore.js';

const log = createLogger('addons');

export class AddonNotFoundError extends Error {
  constructor(transportUrl: string) {
    super(`Addon não instalado: ${transportUrl}`);
    this.name = 'AddonNotFoundError';
  }
}

export class ProtectedAddonError extends Error {
  constructor(name: string) {
    super(`O addon "${name}" é padrão e não pode ser removido.`);
    this.name = 'ProtectedAddonError';
  }
}

type AggregatorEvents = {
  changed: [InstalledAddon[]];
};

function toAddonError(addon: InstalledAddon, err: unknown): AddonError {
  return { addonId: addon.manifest.id, addonName: addon.manifest.name, message: errorMessage(err) };
}

/**
 * Gerencia os addons instalados e agrega as respostas de todos eles:
 * catálogos, busca, metadados (primeiro addon que responder), streams e legendas (todos).
 */
export class AddonAggregator extends TypedEmitter<AggregatorEvents> {
  constructor(
    private readonly store: AddonStore,
    private readonly client: AddonClient,
  ) {
    super();
  }

  /** Carrega a lista persistida e garante o Cinemeta como addon padrão. */
  async init(): Promise<void> {
    const addons = await this.store.load();
    const cinemetaUrl = normalizeManifestUrl(CINEMETA_MANIFEST_URL);
    if (!addons.some((a) => a.transportUrl === cinemetaUrl)) {
      try {
        await this.installInternal(cinemetaUrl, true);
        log.info('Cinemeta instalado como addon padrão.');
      } catch (err) {
        log.error(`Falha ao instalar Cinemeta: ${errorMessage(err)}`);
      }
    }
    void this.refreshManifests();
  }

  list(): InstalledAddon[] {
    return this.store.list();
  }

  async install(url: string): Promise<InstalledAddon> {
    const addon = await this.installInternal(url, false);
    this.emit('changed', this.list());
    return addon;
  }

  async remove(transportUrl: string): Promise<boolean> {
    const addon = this.store.get(transportUrl);
    if (!addon) return false;
    if (addon.protected) throw new ProtectedAddonError(addon.manifest.name);
    const removed = await this.store.remove(addon.transportUrl);
    if (removed) {
      this.client.invalidate(addon.transportUrl);
      this.emit('changed', this.list());
    }
    return removed;
  }

  /** Atualiza os manifests em segundo plano (versões novas de addons). */
  async refreshManifests(): Promise<void> {
    let changed = false;
    await Promise.all(
      this.store.list().map(async (addon) => {
        try {
          const { manifest } = await this.client.fetchManifest(addon.transportUrl);
          if (manifest.version !== addon.manifest.version || JSON.stringify(manifest) !== JSON.stringify(addon.manifest)) {
            await this.store.upsert({ ...addon, manifest, updatedAt: Date.now() });
            this.client.invalidate(addon.transportUrl);
            changed = true;
          }
        } catch (err) {
          log.warn(`Não foi possível atualizar manifest de ${addon.manifest.name}: ${errorMessage(err)}`);
        }
      }),
    );
    if (changed) this.emit('changed', this.list());
  }

  listCatalogs(type?: ContentType): CatalogDescriptor[] {
    return this.store
      .list()
      .flatMap((addon) => toCatalogDescriptors(addon))
      .filter((c) => type === undefined || c.type === type);
  }

  async getCatalog(transportUrl: string, type: ContentType, id: string, extra?: ExtraArgs): Promise<CatalogPage> {
    const addon = this.requireAddon(transportUrl);
    const descriptor = toCatalogDescriptors(addon).find((c) => c.type === type && c.id === id);
    if (!descriptor) throw new AddonNotFoundError(`${transportUrl} (catálogo ${type}/${id})`);
    const response = await this.client.getCatalog(addon.transportUrl, type, id, extra);
    return { descriptor, metas: response.metas };
  }

  /** Executa a busca em todos os catálogos que suportam o extra `search`. */
  async search(query: string, type?: ContentType): Promise<SearchResult> {
    const trimmed = query.trim();
    if (trimmed.length === 0) return { groups: [], errors: [] };

    const targets = this.listCatalogs(type).filter((c) => c.supportsSearch);
    const errors: AddonError[] = [];
    const settled = await Promise.allSettled(
      targets.map(async (descriptor) => {
        const response = await this.client.getCatalog(descriptor.transportUrl, descriptor.type, descriptor.id, {
          search: trimmed,
        });
        return { descriptor, metas: response.metas };
      }),
    );

    const groups = settled.flatMap((result, i) => {
      if (result.status === 'fulfilled') return result.value.metas.length > 0 ? [result.value] : [];
      const descriptor = targets[i]!;
      errors.push({ addonId: descriptor.addonId, addonName: descriptor.addonName, message: errorMessage(result.reason) });
      return [];
    });
    return { groups, errors };
  }

  /**
   * Metadados: tenta os addons compatíveis na ordem de instalação e retorna o primeiro válido.
   * O Cinemeta, como addon padrão, costuma ser o primeiro para ids `tt*`.
   */
  async getMeta(type: ContentType, id: string): Promise<MetaDetail | null> {
    const candidates = this.store.list().filter((a) => addonSupportsResource(a.manifest, 'meta', type, id));
    for (const addon of candidates) {
      try {
        const response = await this.client.getMeta(addon.transportUrl, type, id);
        if (response?.meta) return response.meta;
      } catch (err) {
        const notFound = err instanceof AddonRequestError && err.status === 404;
        if (!notFound) log.warn(`Meta ${type}/${id} falhou em ${addon.manifest.name}: ${errorMessage(err)}`);
      }
    }
    return null;
  }

  /** Streams de todos os addons compatíveis, em paralelo, agrupados por addon. */
  async getStreams(type: ContentType, id: string): Promise<StreamsResult> {
    const candidates = this.store.list().filter((a) => addonSupportsResource(a.manifest, 'stream', type, id));
    const errors: AddonError[] = [];
    const settled = await Promise.allSettled(candidates.map((a) => this.client.getStreams(a.transportUrl, type, id)));

    const groups = settled.flatMap((result, i) => {
      const addon = candidates[i]!;
      if (result.status === 'rejected') {
        errors.push(toAddonError(addon, result.reason));
        return [];
      }
      if (result.value.streams.length === 0) return [];
      return [{ addonId: addon.manifest.id, addonName: addon.manifest.name, streams: result.value.streams }];
    });
    return { groups, errors };
  }

  /** Legendas de todos os addons compatíveis, deduplicadas por URL. */
  async getSubtitles(type: ContentType, id: string, extra?: ExtraArgs): Promise<SubtitlesResult> {
    const candidates = this.store.list().filter((a) => addonSupportsResource(a.manifest, 'subtitles', type, id));
    const errors: AddonError[] = [];
    const settled = await Promise.allSettled(
      candidates.map((a) => this.client.getSubtitles(a.transportUrl, type, id, extra)),
    );

    const seen = new Set<string>();
    const subtitles: SubtitlesResult['subtitles'] = [];
    settled.forEach((result, i) => {
      const addon = candidates[i]!;
      if (result.status === 'rejected') {
        errors.push(toAddonError(addon, result.reason));
        return;
      }
      for (const sub of result.value.subtitles) {
        if (typeof sub?.url !== 'string' || seen.has(sub.url)) continue;
        seen.add(sub.url);
        subtitles.push({ ...sub, addonId: addon.manifest.id });
      }
    });
    return { subtitles, errors };
  }

  private requireAddon(transportUrl: string): InstalledAddon {
    const addon = this.store.get(transportUrl);
    if (!addon) throw new AddonNotFoundError(transportUrl);
    return addon;
  }

  private async installInternal(url: string, isProtected: boolean): Promise<InstalledAddon> {
    const { transportUrl, manifest } = await this.client.fetchManifest(url);
    const now = Date.now();
    const addon: InstalledAddon = {
      transportUrl,
      manifest,
      protected: isProtected || this.store.isProtectedUrl(transportUrl),
      installedAt: now,
      updatedAt: now,
    };
    await this.store.upsert(addon);
    this.client.invalidate(transportUrl);
    log.info(`Addon instalado: ${manifest.name} (${manifest.version}) — ${transportUrl}`);
    return this.store.get(transportUrl) ?? addon;
  }
}
