import type {
  AddonManifest,
  ContentType,
  ExtraArgs,
  FullResourceDescriptor,
  ManifestCatalog,
  ManifestExtraProperty,
  MetaVideo,
  ResourceName,
} from './stremio.js';

export const CINEMETA_MANIFEST_URL = 'https://v3-cinemeta.strem.io/manifest.json';

/** Addon instalado, como é persistido e sincronizado com o mobile. */
export interface InstalledAddon {
  /** URL normalizada do manifest (sempre terminando em `/manifest.json`). */
  transportUrl: string;
  manifest: AddonManifest;
  /** Addons protegidos (ex.: Cinemeta) não podem ser removidos. */
  protected: boolean;
  installedAt: number;
  updatedAt: number;
}

/** Catálogo achatado com referência ao addon de origem, usado nas telas de navegação. */
export interface CatalogDescriptor {
  addonId: string;
  addonName: string;
  transportUrl: string;
  type: ContentType;
  id: string;
  name: string;
  extra: ManifestExtraProperty[];
  supportsSearch: boolean;
  /** Catálogos que exigem um extra (ex.: busca) não aparecem na home. */
  requiresExtra: boolean;
}

export class AddonUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AddonUrlError';
  }
}

/**
 * Normaliza a URL informada pelo usuário:
 * - `stremio://host/...` vira `https://host/...`
 * - remove espaços, query string de tracking e barras finais duplicadas
 * - garante sufixo `/manifest.json`
 */
export function normalizeManifestUrl(input: string): string {
  let raw = input.trim();
  if (raw.length === 0) throw new AddonUrlError('URL do addon vazia.');

  if (/^stremio:\/\//i.test(raw)) raw = raw.replace(/^stremio:\/\//i, 'https://');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `https://${raw}`;

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AddonUrlError(`URL inválida: ${input}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new AddonUrlError(`Protocolo não suportado: ${url.protocol}`);
  }

  url.hash = '';
  let pathname = url.pathname.replace(/\/+$/, '');
  if (!pathname.endsWith('/manifest.json')) pathname = `${pathname}/manifest.json`;
  url.pathname = pathname;
  return url.toString();
}

/** URL base do addon (sem `/manifest.json`), usada para montar os endpoints. */
export function getAddonBaseUrl(transportUrl: string): string {
  const url = new URL(transportUrl);
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/manifest\.json$/, '').replace(/\/+$/, '');
  return url.toString().replace(/\/+$/, '');
}

/** Serializa extras no formato do Stremio: `genre=Action&skip=100`. Ordem estável por chave. */
export function encodeExtra(extra: ExtraArgs | undefined): string {
  if (!extra) return '';
  return Object.keys(extra)
    .filter((key) => extra[key] !== undefined && extra[key] !== '')
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(extra[key]))}`)
    .join('&');
}

/** Monta `{base}/{resource}/{type}/{id}[/{extra}].json`. */
export function buildResourceUrl(
  transportUrl: string,
  resource: ResourceName,
  type: ContentType,
  id: string,
  extra?: ExtraArgs,
): string {
  const base = getAddonBaseUrl(transportUrl);
  const extraPart = encodeExtra(extra);
  const path = [resource, encodeURIComponent(type), encodeURIComponent(id)].join('/');
  return `${base}/${path}${extraPart ? `/${extraPart}` : ''}.json`;
}

export interface ManifestValidationResult {
  ok: boolean;
  errors: string[];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

export function validateManifest(value: unknown): ManifestValidationResult {
  const errors: string[] = [];
  if (typeof value !== 'object' || value === null) {
    return { ok: false, errors: ['Manifest não é um objeto JSON.'] };
  }
  const m = value as Record<string, unknown>;

  for (const key of ['id', 'version', 'name'] as const) {
    if (typeof m[key] !== 'string' || (m[key] as string).length === 0) errors.push(`Campo "${key}" ausente ou inválido.`);
  }
  if (!isStringArray(m.types)) errors.push('Campo "types" deve ser um array de strings.');
  if (m.idPrefixes !== undefined && !isStringArray(m.idPrefixes)) errors.push('Campo "idPrefixes" inválido.');

  if (!Array.isArray(m.resources) || m.resources.length === 0) {
    errors.push('Campo "resources" deve ser um array não vazio.');
  } else {
    m.resources.forEach((r, i) => {
      if (typeof r === 'string') return;
      if (typeof r === 'object' && r !== null && typeof (r as { name?: unknown }).name === 'string') return;
      errors.push(`Recurso #${i} inválido.`);
    });
  }

  if (!Array.isArray(m.catalogs)) {
    errors.push('Campo "catalogs" deve ser um array.');
  } else {
    m.catalogs.forEach((c, i) => {
      const cat = c as Record<string, unknown> | null;
      if (!cat || typeof cat.type !== 'string' || typeof cat.id !== 'string') errors.push(`Catálogo #${i} sem "type"/"id".`);
    });
  }

  return { ok: errors.length === 0, errors };
}

function toFullResource(resource: AddonManifest['resources'][number], manifest: AddonManifest): Required<FullResourceDescriptor> {
  if (typeof resource === 'string') {
    return { name: resource, types: manifest.types, idPrefixes: manifest.idPrefixes ?? [] };
  }
  return {
    name: resource.name,
    types: resource.types ?? manifest.types,
    idPrefixes: resource.idPrefixes ?? manifest.idPrefixes ?? [],
  };
}

/**
 * Indica se o addon atende `resource` para o `type`/`id` informados,
 * respeitando `types` e `idPrefixes` (do recurso ou do manifest).
 * Para `catalog`, o filtro é feito pelos catálogos declarados.
 */
export function addonSupportsResource(
  manifest: AddonManifest,
  resource: ResourceName,
  type: ContentType,
  id?: string,
): boolean {
  if (resource === 'catalog') return manifest.catalogs.some((c) => c.type === type);
  return manifest.resources.some((r) => {
    const full = toFullResource(r, manifest);
    if (full.name !== resource) return false;
    if (!full.types.includes(type)) return false;
    if (id === undefined || full.idPrefixes.length === 0) return true;
    return full.idPrefixes.some((prefix) => id.startsWith(prefix));
  });
}

/** Converte formatos legados (`extraSupported`/`extraRequired`/`genres`) para `extra`. */
export function normalizeCatalogExtra(catalog: ManifestCatalog): ManifestExtraProperty[] {
  if (Array.isArray(catalog.extra)) return catalog.extra;
  const required = new Set(catalog.extraRequired ?? []);
  const names = new Set([...(catalog.extraSupported ?? []), ...required]);
  return [...names].map((name) => {
    const prop: ManifestExtraProperty = { name, isRequired: required.has(name) };
    if (name === 'genre' && catalog.genres) prop.options = catalog.genres;
    return prop;
  });
}

export function toCatalogDescriptors(addon: InstalledAddon): CatalogDescriptor[] {
  return addon.manifest.catalogs.map((catalog) => {
    const extra = normalizeCatalogExtra(catalog);
    return {
      addonId: addon.manifest.id,
      addonName: addon.manifest.name,
      transportUrl: addon.transportUrl,
      type: catalog.type,
      id: catalog.id,
      name: catalog.name ?? catalog.id,
      extra,
      supportsSearch: extra.some((e) => e.name === 'search'),
      requiresExtra: extra.some((e) => e.isRequired === true),
    };
  });
}

function videoSeason(v: MetaVideo): number {
  return typeof v.season === 'number' ? v.season : 0;
}

function videoEpisode(v: MetaVideo): number {
  if (typeof v.episode === 'number') return v.episode;
  if (typeof v.number === 'number') return v.number;
  return 0;
}

/**
 * Ordena vídeos de uma série: temporada, episódio e, por fim, data de lançamento.
 * Especiais (temporada 0) ficam no final para não interromperem o "próximo episódio".
 */
export function sortVideos(videos: MetaVideo[]): MetaVideo[] {
  return [...videos].sort((a, b) => {
    const sa = videoSeason(a) === 0 ? Number.MAX_SAFE_INTEGER : videoSeason(a);
    const sb = videoSeason(b) === 0 ? Number.MAX_SAFE_INTEGER : videoSeason(b);
    if (sa !== sb) return sa - sb;
    const ea = videoEpisode(a);
    const eb = videoEpisode(b);
    if (ea !== eb) return ea - eb;
    const ra = a.released ? Date.parse(a.released) : 0;
    const rb = b.released ? Date.parse(b.released) : 0;
    return ra - rb;
  });
}

/** Retorna o vídeo seguinte ao `videoId`, ou `null` se for o último/inexistente. */
export function findNextVideo(videos: MetaVideo[] | undefined, videoId: string): MetaVideo | null {
  if (!videos || videos.length === 0) return null;
  const sorted = sortVideos(videos);
  const index = sorted.findIndex((v) => v.id === videoId);
  if (index < 0) return null;
  const current = sorted[index];
  const next = sorted[index + 1];
  if (!current || !next) return null;
  if (videoSeason(current) !== 0 && videoSeason(next) === 0) return null;
  return next;
}
