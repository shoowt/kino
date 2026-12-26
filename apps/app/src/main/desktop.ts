import { app, clipboard, desktopCapturer, net, session, type DesktopCapturerSource } from 'electron';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { Pushes, ShareSource } from '../api.js';
import type { Host, Sharing, Updating } from './host.js';
import { Sound, type SoundApp } from './sound.js';
import { EMBEDS_VIDEO, type Windows } from './windows.js';

const THUMBNAIL_WAIT_MS = 2_500;
const LAUNCHER = fileURLToPath(new URL('../../../../scripts/launch.mjs', import.meta.url));

/** Uma janela travada pode segurar as miniaturas: depois de um tempo, a lista vem sem elas. */
async function listSources(kind: 'screen' | 'window'): Promise<DesktopCapturerSource[]> {
  const list = (width: number, height: number): Promise<DesktopCapturerSource[]> =>
    desktopCapturer.getSources({ types: [kind], thumbnailSize: { width, height }, fetchWindowIcons: kind === 'window' });
  // No Wayland cada pedido abre uma pergunta do sistema: lá, um só.
  if (process.env.XDG_SESSION_TYPE === 'wayland') return list(320, 180);
  let timer: NodeJS.Timeout | undefined;
  const plain = new Promise<DesktopCapturerSource[]>((resolve) => {
    timer = setTimeout(() => void list(0, 0).then((found) => found.length > 0 && resolve(found), () => undefined), THUMBNAIL_WAIT_MS);
  });
  return Promise.race([list(320, 180), plain]).finally(() => clearTimeout(timer));
}

/** A transmissão da tela no computador: o que mostrar e o som de cada programa. */
class DesktopSharing implements Sharing {
  private readonly sound: Sound;
  private readonly icons = new Map<string, string | null>();
  private readonly shareable = new Map<string, DesktopCapturerSource>();
  private picked: DesktopCapturerSource | null = null;

  constructor(
    private readonly windows: Windows,
    dataDir: string,
  ) {
    this.sound = new Sound(dataDir);
    this.sound.on('apps', (apps) => void this.showSounds(apps));
    this.sound.on('pcm', (block) => windows.pushToMain('sound', block));
    this.sound.on('failed', (error) => windows.pushToMain('sounds', { apps: [], error, ready: true }));
    session.defaultSession.setDisplayMediaRequestHandler((request, answer) => {
      const source = this.picked;
      this.picked = null;
      const allowed = request.frame === windows.main.webContents.mainFrame;
      // Sem uma tela escolhida no KINO, a captura é recusada.
      answer(source && allowed ? { video: source } : {});
    });
    app.on('will-quit', () => this.sound.stop());
  }

  async sources(kind: ShareSource['kind']): Promise<ShareSource[]> {
    const own = this.windows.sourceIds();
    const sources = (await listSources(kind)).filter((s) => !own.has(s.id) && s.name.trim());
    for (const id of this.shareable.keys()) if (id.startsWith(`${kind}:`)) this.shareable.delete(id);
    for (const source of sources) this.shareable.set(source.id, source);
    return sources.map((s, i) => ({
      id: s.id,
      kind,
      name: kind === 'window' ? s.name : sources.length > 1 ? `Tela ${i + 1}` : 'Tela inteira',
      image: s.thumbnail.isEmpty() ? null : s.thumbnail.toDataURL(),
      icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
    }));
  }

  pick(id: string): void {
    const source = this.shareable.get(id);
    if (!source) throw new Error('Essa janela não está mais aberta. Atualize a lista.');
    this.picked = source;
  }

  listenSounds(on: boolean): void {
    if (!on) {
      this.sound.stop();
      return;
    }
    this.sound.start().catch((err: unknown) => this.windows.pushToMain('sounds', { apps: [], error: err instanceof Error ? err.message : String(err), ready: true }));
  }

  chooseSounds(keys: string[]): void {
    this.sound.choose(keys);
  }

  private async showSounds(apps: SoundApp[]): Promise<void> {
    if (process.platform === 'win32') {
      for (const { key } of apps) {
        if (this.icons.has(key)) continue;
        this.icons.set(key, null);
        const icon = await app.getFileIcon(key, { size: 'normal' }).catch(() => null);
        this.icons.set(key, icon && !icon.isEmpty() ? icon.toDataURL() : null);
      }
    }
    this.windows.pushToMain('sounds', { apps: apps.map((a) => ({ ...a, icon: this.icons.get(a.key) ?? null })), error: null, ready: true });
  }
}

/** Abre o KINO de novo depois que esta janela terminar de fechar. */
let reopen = false;
export function reopenIfAsked(): void {
  if (reopen) launch(['app']).unref();
}

function launch(args: string[]): ReturnType<typeof spawn> {
  // Aberto pelo comando `kino`, o Node dele vem em `KINO_NODE`; sem ele, o próprio Electron faz esse papel.
  const node = process.env.KINO_NODE;
  const env = { ...process.env, ...(node ? {} : { ELECTRON_RUN_AS_NODE: '1' }) };
  return spawn(node ?? process.execPath, [LAUNCHER, ...args], { env, detached: args[0] === 'app', stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
}

/** A mesma atualização do `kino atualizar`, com o KINO aberto. */
const updating: Updating = {
  install: () =>
    new Promise((resolve, reject) => {
      const failed = (): void => reject(new Error('A atualização não terminou. Feche o KINO e rode no terminal: kino atualizar'));
      const child = launch(['atualizar']);
      child.once('error', failed);
      child.once('exit', (code) => (code === 0 ? resolve() : failed()));
    }),
  restart: () => {
    reopen = true;
    app.quit();
  },
};

export class DesktopHost implements Host {
  readonly device = 'computer';
  readonly userName = null;
  readonly engine: Host['engine'];
  readonly sharing: Sharing;
  readonly updating = updating;

  constructor(
    private readonly windows: Windows,
    dataDir: string,
  ) {
    this.engine = { mpvWindow: EMBEDS_VIDEO ? () => windows.videoId() : null, openPage: (url) => windows.openPage(url) };
    this.sharing = new DesktopSharing(windows, dataDir);
  }

  push<K extends keyof Pushes>(name: K, data: Pushes[K]): void {
    this.windows.push(name, data);
  }
  pushToMain<K extends keyof Pushes>(name: K, data: Pushes[K]): void {
    this.windows.pushToMain(name, data);
  }
  isFocused(): boolean {
    return this.windows.main.isFocused();
  }
  focus(): void {
    this.windows.main.focus();
  }
  attention(): void {
    this.windows.main.flashFrame(true);
  }
  setContent(content: 'none' | 'mpv' | 'page'): void {
    this.windows.setContent(content);
  }
  setFullscreen(on: boolean): void {
    this.windows.setFullscreen(on);
  }
  place(box: Parameters<Host['place']>[0]): void {
    this.windows.place(box);
  }
  setFrame(color: string, ink: string): void {
    this.windows.setFrame(color, ink);
  }
  copy(text: string): void {
    clipboard.writeText(text);
  }
  async fetchImage(url: string, signal: AbortSignal): Promise<{ ok: boolean; bytes: Uint8Array }> {
    const response = await net.fetch(url, { signal, credentials: 'omit' });
    return { ok: response.ok, bytes: new Uint8Array(await response.arrayBuffer()) };
  }
}
