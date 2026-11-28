import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** Pastas de pacotes do winget (`shinchiro.mpv_<hash>`), que nem sempre entram no PATH do processo atual. */
function wingetPackageDirs(localAppData: string): string[] {
  const root = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
  try {
    return fs
      .readdirSync(root)
      .filter((name) => /^shinchiro\.mpv_/i.test(name))
      .map((name) => path.join(root, name, 'mpv.exe'));
  } catch {
    return [];
  }
}

function windowsCandidates(): string[] {
  const localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const programFiles = process.env.ProgramFiles ?? 'C:\\Program Files';
  const programData = process.env.ProgramData ?? 'C:\\ProgramData';
  const appDir = path.dirname(process.execPath);
  return [
    // mpv empacotado junto com o KINO
    path.join(appDir, 'mpv', 'mpv.exe'),
    path.join(appDir, 'mpv.exe'),
    path.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'mpv.exe'),
    ...wingetPackageDirs(localAppData),
    path.join(programFiles, 'mpv', 'mpv.exe'),
    // Instalador usado pelo pacote winget shinchiro.mpv
    path.join(programFiles, 'MPV Player', 'mpv.exe'),
    path.join(localAppData, 'Programs', 'mpv', 'mpv.exe'),
    path.join(os.homedir(), 'scoop', 'apps', 'mpv', 'current', 'mpv.exe'),
    path.join(os.homedir(), 'scoop', 'shims', 'mpv.exe'),
    path.join(programData, 'chocolatey', 'bin', 'mpv.exe'),
  ];
}

function unixCandidates(): string[] {
  return ['/usr/bin/mpv', '/usr/local/bin/mpv', '/snap/bin/mpv', '/opt/homebrew/bin/mpv', '/opt/local/bin/mpv'];
}

/**
 * Localiza o executável do mpv. Chamado a cada inicialização do player, então instalar o mpv
 * com o KINO aberto funciona sem reiniciar. Ordem: caminho configurado → locais conhecidos → PATH.
 */
export function locateMpv(configured: string | null): string {
  if (configured) return configured;
  const candidates = process.platform === 'win32' ? windowsCandidates() : unixCandidates();
  return candidates.find(isFile) ?? (process.platform === 'win32' ? 'mpv.exe' : 'mpv');
}

export const MPV_INSTALL_HINT =
  process.platform === 'win32'
    ? 'Instale com "winget install shinchiro.mpv" ou defina KINO_MPV_PATH.'
    : 'Instale o mpv pelo gerenciador de pacotes (ex.: "sudo apt install mpv") ou defina KINO_MPV_PATH.';
