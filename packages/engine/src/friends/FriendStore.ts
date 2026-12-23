import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cleanName } from '../room/protocol.js';
import { createLogger, errorMessage } from '../util/logger.js';

const log = createLogger('friends');

/**
 * `sent`: pedido enviado, falta a pessoa aceitar. `received`: pedido recebido, falta responder.
 * `refused`: recusado ou removido; a pessoa não consegue mais se conectar nem pedir de novo.
 */
export type FriendStatus = 'friend' | 'sent' | 'received' | 'refused';

export interface FriendRecord {
  /** Chave pública em hexadecimal. */
  key: string;
  name: string | null;
  status: FriendStatus;
}

interface FriendFile {
  version: 1;
  /** Semente da chave deste usuário: quem a tiver se passa por ele. */
  seed: string;
  name: string;
  visible: boolean;
  people: FriendRecord[];
}

const STATUSES: readonly string[] = ['friend', 'sent', 'received', 'refused'];

function parse(raw: string): FriendFile {
  const data = JSON.parse(raw) as Partial<FriendFile> | null;
  if (!data || typeof data.seed !== 'string' || !/^[\da-f]{64}$/.test(data.seed)) throw new Error('identidade inválida');
  const people = Array.isArray(data.people) ? data.people : [];
  return {
    version: 1,
    seed: data.seed,
    name: cleanName(data.name),
    visible: data.visible !== false,
    people: people
      .filter((p) => typeof p?.key === 'string' && /^[\da-f]{64}$/.test(p.key) && STATUSES.includes(p.status))
      .map((p) => ({ key: p.key, name: typeof p.name === 'string' ? cleanName(p.name) : null, status: p.status })),
  };
}

/**
 * Identidade e lista de amigos em `amigos.json`. Cada mudança relê o arquivo antes de gravar,
 * para dois terminais abertos ao mesmo tempo não apagarem o que o outro fez.
 */
export class FriendStore {
  private data: FriendFile | null = null;
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'amigos.json');
    this.reload();
  }

  get identity(): Pick<FriendFile, 'seed' | 'name' | 'visible'> | null {
    return this.data;
  }

  get people(): readonly FriendRecord[] {
    return this.data?.people ?? [];
  }

  get(key: string): FriendRecord | undefined {
    return this.people.find((p) => p.key === key);
  }

  reload(): void {
    try {
      this.data = parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.data = null;
        return;
      }
      if (this.data) return;
      // Guarda o arquivo ilegível: a identidade perdida não pode ser recriada.
      const backup = `${this.file}.invalido-${Date.now()}`;
      log.error(`${this.file} está ilegível (${errorMessage(err)}). Uma cópia fica em ${backup}.`);
      fs.copyFileSync(this.file, backup);
    }
  }

  /** Cria a identidade ou, se já existir, só troca o nome. */
  setName(name: string): void {
    this.reload();
    this.save({ ...(this.data ?? { version: 1, seed: randomBytes(32).toString('hex'), visible: true, people: [] }), name: cleanName(name) });
  }

  setVisible(visible: boolean): void {
    this.reload();
    if (this.data) this.save({ ...this.data, visible });
  }

  /** Adiciona ou altera uma pessoa. O nome atual é mantido se não vier outro. */
  set(key: string, status: FriendStatus, name?: string): void {
    this.reload();
    if (!this.data) return;
    const previous = this.get(key);
    const next: FriendRecord = { key, status, name: name ?? previous?.name ?? null };
    if (previous && previous.status === next.status && previous.name === next.name) return;
    const people = previous ? this.data.people.map((p) => (p.key === key ? next : p)) : [...this.data.people, next];
    this.save({ ...this.data, people });
  }

  delete(key: string): void {
    this.reload();
    if (this.data) this.save({ ...this.data, people: this.data.people.filter((p) => p.key !== key) });
  }

  private save(data: FriendFile): void {
    this.data = data;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const content = `${JSON.stringify(data, null, 2)}\n`;
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, content, { mode: 0o600 });
    try {
      fs.renameSync(temp, this.file);
    } catch {
      // No Windows, a troca falha se outro programa estiver lendo o arquivo.
      fs.writeFileSync(this.file, content, { mode: 0o600 });
      fs.rmSync(temp, { force: true });
    }
  }
}
