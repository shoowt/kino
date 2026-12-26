import { BaseWindow, BrowserWindow, nativeTheme, screen, session, shell, WebContentsView, type BaseWindowConstructorOptions } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Box, Pushes } from '../api.js';

const WINDOWS = process.platform === 'win32';
/** No macOS o mpv não desenha na janela de outro programa: ele abre a própria. */
export const EMBEDS_VIDEO = process.platform !== 'darwin';
export const PAGE = 'kino://app/';
const TOP_HEIGHT = 64;
const BASE_COLOR = '#0d2a33';

const webPreferences = {
  preload: path.join(path.dirname(fileURLToPath(import.meta.url)), 'preload.cjs'),
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  // O vídeo cobre a janela em tela cheia, e o sistema trataria a página como escondida.
  backgroundThrottling: false,
};

/**
 * As janelas do KINO, uma sobre a outra: a principal; a do vídeo, onde o mpv desenha ou a página do
 * YouTube aparece; e, por cima, uma transparente com os controles. As duas de cima acompanham a área
 * do vídeo na principal.
 */
export class Windows {
  readonly main: BrowserWindow;
  private readonly video: BaseWindow;
  private readonly controls: BrowserWindow;
  private page: WebContentsView | null = null;

  private box: Box | null = null;
  private content: 'none' | 'mpv' | 'page' = 'none';
  private shown = '';

  constructor(onFullscreen: (on: boolean) => void) {
    nativeTheme.themeSource = 'dark';
    const { workAreaSize } = screen.getPrimaryDisplay();
    this.main = new BrowserWindow({
      width: Math.min(1360, workAreaSize.width),
      height: Math.min(860, workAreaSize.height),
      minWidth: 1000,
      minHeight: 640,
      show: false,
      title: 'KINO',
      icon: fileURLToPath(new URL('../../ui/icon.png', import.meta.url)),
      backgroundColor: BASE_COLOR,
      ...(WINDOWS ? { titleBarStyle: 'hidden', titleBarOverlay: { color: BASE_COLOR, symbolColor: '#eef6f8', height: TOP_HEIGHT } } : {}),
      webPreferences,
    });
    this.main.removeMenu();

    const layer: BaseWindowConstructorOptions = {
      frame: false,
      show: false,
      skipTaskbar: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
      thickFrame: false,
      roundedCorners: false,
    };
    this.video = new BaseWindow({ ...layer, parent: this.main, backgroundColor: '#000000' });
    this.controls = new BrowserWindow({
      ...layer,
      parent: this.video,
      transparent: true,
      // No Windows, o teclado fica sempre com a janela principal.
      focusable: !WINDOWS,
      webPreferences,
    });

    for (const window of [this.main, this.controls]) lockNavigation(window.webContents, PAGE);
    for (const window of [this.video, this.controls]) {
      window.on('close', (event) => {
        if (this.main.isDestroyed()) return;
        event.preventDefault();
        this.main.close();
      });
    }
    for (const event of ['move', 'resize', 'restore', 'show'] as const) this.main.on(event as 'move', () => this.arrange());
    this.main.on('enter-full-screen', () => onFullscreen(true));
    this.main.on('leave-full-screen', () => onFullscreen(false));
    this.main.once('ready-to-show', () => this.main.show());
  }

  async load(): Promise<void> {
    await Promise.all([this.main.loadURL(`${PAGE}index.html`), this.controls.loadURL(`${PAGE}controls.html`)]);
  }

  owns(contents: Electron.WebContents): boolean {
    return contents === this.main.webContents || contents === this.controls.webContents;
  }

  push(name: string, data: unknown): void {
    for (const window of [this.main, this.controls]) if (!window.isDestroyed()) window.webContents.send('push', name, data);
  }

  /** Só a janela principal precisa do que passa muitas vezes por segundo, como o som. */
  pushToMain<K extends keyof Pushes>(name: K, data: Pushes[K]): void {
    if (!this.main.isDestroyed()) this.main.webContents.send('push', name, data);
  }

  /** As janelas do KINO, para não aparecerem entre as que podem ser transmitidas. */
  sourceIds(): Set<string> {
    return new Set([this.main, this.video, this.controls].map((window) => window.getMediaSourceId()));
  }

  /** Identificador da janela do vídeo, no formato do `--wid` do mpv. */
  videoId(): string {
    const handle = this.video.getNativeWindowHandle();
    return handle.length >= 8 ? handle.readBigUInt64LE().toString() : handle.readUInt32LE().toString();
  }

  /** Abre a página do YouTube na área do vídeo. */
  openPage(url: string): void {
    if (this.page) this.video.contentView.removeChildView(this.page);
    this.page?.webContents.close();
    const guest = session.fromPartition('youtube');
    guest.setPermissionRequestHandler((_contents, permission, done) => done(permission === 'fullscreen'));
    guest.setPermissionCheckHandler((_contents, permission) => permission === 'fullscreen');
    const page = new WebContentsView({
      webPreferences: { session: guest, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, autoplayPolicy: 'no-user-gesture-required' },
    });
    this.page = page;
    lockNavigation(page.webContents, url);
    // A tela cheia do YouTube vale para a janela do KINO inteira.
    page.webContents.on('enter-html-full-screen', () => this.setFullscreen(true));
    page.webContents.on('leave-html-full-screen', () => this.setFullscreen(false));
    page.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') this.setFullscreen(false);
    });
    this.video.contentView.addChildView(page);
    page.setVisible(this.content === 'page');
    void page.webContents.loadURL(url).catch(() => undefined);
    this.shown = '';
    this.arrange();
  }

  setFullscreen(on: boolean): void {
    if (this.main.isFullScreen() !== on) this.main.setFullScreen(on);
  }

  place(box: Box | null): void {
    this.box = box;
    this.arrange();
  }

  setContent(content: 'none' | 'mpv' | 'page'): void {
    if (content === this.content) return;
    this.content = content;
    this.page?.setVisible(content === 'page');
    this.arrange();
  }

  setFrame(color: string, ink: string): void {
    if (WINDOWS) this.main.setTitleBarOverlay({ color, symbolColor: ink, height: TOP_HEIGHT });
    this.main.setBackgroundColor(color);
  }

  focus(): void {
    if (this.main.isMinimized()) this.main.restore();
    this.main.show();
    this.main.focus();
  }

  private arrange(): void {
    if (this.main.isDestroyed()) return;
    const { box } = this;
    if (!box || this.content === 'none' || !this.main.isVisible() || this.main.isMinimized()) {
      if (this.shown === '') return;
      this.shown = '';
      this.controls.hide();
      this.video.hide();
      return;
    }
    const origin = this.main.getContentBounds();
    const [left, top] = [Math.round(box.x), Math.round(box.y)];
    const bounds = { x: origin.x + left, y: origin.y + top, width: Math.round(box.x + box.width) - left, height: Math.round(box.y + box.height) - top };
    // O YouTube traz os próprios controles; na miniatura, a camada só serve para voltar ao player.
    const controls = this.content === 'mpv' || box.mini;
    const next = JSON.stringify([bounds, controls]);
    if (next === this.shown) return;
    const wasHidden = this.shown === '';
    this.shown = next;
    fit(this.video, bounds);
    this.page?.setBounds({ x: 0, y: 0, width: bounds.width, height: bounds.height });
    fit(this.controls, bounds);
    if (wasHidden && EMBEDS_VIDEO) this.video.showInactive();
    if (controls) this.controls.showInactive();
    else this.controls.hide();
  }
}

/** Ao passar para um monitor com outra escala, o sistema redimensiona a janela: a segunda vez acerta o tamanho. */
function fit(window: BaseWindow, bounds: Electron.Rectangle): void {
  window.setBounds(bounds);
  const { width, height } = window.getBounds();
  if (Math.abs(width - bounds.width) > 1 || Math.abs(height - bounds.height) > 1) window.setBounds(bounds);
}

/** Mantém a página onde está; links externos abrem no navegador do usuário. */
function lockNavigation(contents: Electron.WebContents, home: string): void {
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event) => {
    if (!event.url.startsWith(home)) event.preventDefault();
  });
}
