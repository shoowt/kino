import { setLogSink } from '@kino/engine';
import { app, dialog, ipcMain, net, protocol } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Api } from '../api.js';
import { DesktopHost, reopenIfAsked } from './desktop.js';
import { Kino } from './kino.js';
import { Windows } from './windows.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2' };
const CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src http: https: blob: data:; font-src 'self'; base-uri 'none'; form-action 'none'";
const STOP_TIMEOUT_MS = 6_000;

protocol.registerSchemesAsPrivileged([{ scheme: 'kino', privileges: { standard: true, secure: true } }]);
// O mpv só desenha na janela de outro programa pelo X11, que também existe nas sessões Wayland.
if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform', 'x11');
// A placa de vídeo virtual costuma congelar a imagem: os cliques chegam, mas a tela não muda.
if (process.env.KINO_GPU === '0' || (process.env.KINO_GPU !== '1' && isVirtualLinux())) app.disableHardwareAcceleration();
// Na transmissão de tela, dois computadores na mesma rede se acham pelo endereço local. Só a sala, que é criptografada, o recebe.
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
app.setName('KINO');
if (process.platform === 'win32') app.setAppUserModelId('kino.app');

function isVirtualLinux(): boolean {
  if (process.platform !== 'linux') return false;
  return ['sys_vendor', 'product_name'].some((name) => {
    try {
      return /virtualbox|innotek|vmware|qemu|kvm|bochs|parallels|xen|virtual machine/i.test(fs.readFileSync(`/sys/class/dmi/id/${name}`, 'utf8'));
    } catch {
      return false;
    }
  });
}

/** Serve só os arquivos da interface. */
function serveInterface(): void {
  protocol.handle('kino', async (request) => {
    const name = /^\/([\w-]+\.(?:html|css|js|woff2))$/.exec(new URL(request.url).pathname)?.[1];
    if (!name) return new Response(null, { status: 404 });
    const file = path.join(ROOT, name.endsWith('.js') ? 'dist/ui' : 'ui', name);
    const response = await net.fetch(pathToFileURL(file).href).catch(() => null);
    if (!response?.ok) return new Response(null, { status: 404 });
    return new Response(response.body, {
      headers: { 'Content-Type': TYPES[path.extname(name)]!, 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-cache' },
    });
  });
}

async function open(): Promise<void> {
  serveInterface();
  let kino: Kino | null = null;
  const windows = new Windows((on) => kino?.setFullscreen(on));
  kino = new Kino(new DesktopHost(windows, Kino.dataDir()));
  const { api, engine } = kino;

  const log = fs.createWriteStream(path.join(engine.config.dataDir, 'kino.log'), { flags: 'a' });
  setLogSink((_level, line) => log.write(`${line}\n`));

  ipcMain.handle('call', async (event, method: keyof Api, args: unknown[]) => {
    if (!windows.owns(event.sender) || event.senderFrame !== event.sender.mainFrame || !Object.hasOwn(api, method)) return { error: 'Pedido recusado.' };
    try {
      return { value: await (api[method] as (...args: unknown[]) => unknown)(...args) };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  });

  app.on('second-instance', () => windows.focus());

  let leaving = false;
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', (event) => {
    event.preventDefault();
    if (leaving) return;
    leaving = true;
    const timeout = new Promise((resolve) => setTimeout(resolve, STOP_TIMEOUT_MS));
    void Promise.race([engine.stop().catch(() => undefined), timeout]).then(() => {
      reopenIfAsked();
      app.exit(0);
    });
  });

  await Promise.all([windows.load(), kino.start()]);
}

/** Mesma pasta de dados do terminal: addons, amigos e fila valem para os dois. */
const data = Kino.dataDir();
fs.mkdirSync(data, { recursive: true });
app.setPath('userData', path.join(data, 'janela'));

if (!app.requestSingleInstanceLock()) app.exit(0);
else {
  app
    .whenReady()
    .then(open)
    .catch((err: unknown) => {
      dialog.showErrorBox('O KINO não abriu', err instanceof Error ? err.message : String(err));
      app.exit(1);
    });
}

