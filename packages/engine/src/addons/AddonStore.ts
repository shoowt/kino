import fs from 'node:fs/promises';
import path from 'node:path';
import { CINEMETA_MANIFEST_URL, normalizeManifestUrl, type InstalledAddon } from '@kino/shared';
import { createLogger } from '../util/logger.js';

const log = createLogger('addons:store');

interface StoreFile {
  version: 1;
  addons: InstalledAddon[];
}

/** Persistência da lista de addons em JSON, com escrita atômica. */
export class AddonStore {
  private addons: InstalledAddon[] = [];
  private writeChain: Promise<void> = Promise.resolve();
  private readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'addons.json');
  }

  async load(): Promise<InstalledAddon[]> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StoreFile>;
      this.addons = Array.isArray(parsed.addons)
        ? parsed.addons.filter((a) => typeof a?.transportUrl === 'string' && typeof a?.manifest?.id === 'string')
        : [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn(`Não foi possível ler ${this.filePath}; iniciando lista vazia.`, err);
      }
      this.addons = [];
    }
    return this.list();
  }

  list(): InstalledAddon[] {
    return this.addons.map((a) => ({ ...a }));
  }

  get(transportUrl: string): InstalledAddon | undefined {
    const normalized = normalizeManifestUrl(transportUrl);
    return this.addons.find((a) => a.transportUrl === normalized);
  }

  /** Insere ou atualiza (mesma URL ou mesmo `manifest.id`), mantendo a posição original. */
  async upsert(addon: InstalledAddon): Promise<void> {
    const index = this.addons.findIndex(
      (a) => a.transportUrl === addon.transportUrl || a.manifest.id === addon.manifest.id,
    );
    if (index >= 0) {
      const previous = this.addons[index]!;
      this.addons[index] = { ...addon, installedAt: previous.installedAt, protected: previous.protected || addon.protected };
    } else {
      this.addons.push(addon);
    }
    await this.persist();
  }

  async remove(transportUrl: string): Promise<boolean> {
    const normalized = normalizeManifestUrl(transportUrl);
    const before = this.addons.length;
    this.addons = this.addons.filter((a) => a.transportUrl !== normalized || a.protected);
    const removed = this.addons.length !== before;
    if (removed) await this.persist();
    return removed;
  }

  isProtectedUrl(transportUrl: string): boolean {
    return normalizeManifestUrl(transportUrl) === normalizeManifestUrl(CINEMETA_MANIFEST_URL);
  }

  private persist(): Promise<void> {
    const snapshot: StoreFile = { version: 1, addons: this.list() };
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.${process.pid}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(snapshot, null, 2), 'utf8');
        await fs.rename(tmp, this.filePath);
      });
    return this.writeChain;
  }
}
