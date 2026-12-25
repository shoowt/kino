import { spawn } from 'node:child_process';
import { createLogger, errorMessage } from '../util/logger.js';

const log = createLogger('web');

/** Abre um endereço no navegador padrão. Falhas só vão para o log: o endereço também aparece no terminal. */
export function openBrowser(url: string, command: string | null): void {
  const [file, ...args] = command
    ? [command]
    : process.platform === 'win32'
      ? ['rundll32.exe', 'url.dll,FileProtocolHandler']
      : [process.platform === 'darwin' ? 'open' : 'xdg-open'];
  try {
    const child = spawn(file!, [...args, url], { stdio: 'ignore', detached: true, windowsHide: true });
    child.once('error', (err) => log.warn(`Navegador não aberto: ${errorMessage(err)}`));
    child.unref();
  } catch (err) {
    log.warn(`Navegador não aberto: ${errorMessage(err)}`);
  }
}
