import { findUpdate, type Release } from '@kino/engine';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pc from 'picocolors';
import type { Ctx } from '../context.js';
import { releaseKeyboard } from '../ui/keyboard.js';
import { choose, clearScreen, notice, setStatusLine } from '../ui/prompt.js';
import { columns, errorLine, fit, successLine } from '../ui/term.js';

const LAUNCHER = fileURLToPath(new URL('../../../../scripts/launch.mjs', import.meta.url));

let release: Release | null = null;
const listeners = new Set<() => void>();

/** Procura uma versão nova em segundo plano e avisa no topo das telas. */
export function watchUpdates(ctx: Ctx): void {
  setStatusLine('update', () => release && pc.yellow(fit(`KINO ${release.version} disponível · veja as novidades no menu inicial`, columns() - 1)));
  void findUpdate(ctx.engine.config.updateUrl).then((found) => {
    release = found;
    if (found) for (const listener of listeners) listener();
  });
}

export function newRelease(): Release | null {
  return release;
}

export function onRelease(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Mostra o que mudou e atualiza. Retorna `true` se o KINO precisa ser aberto de novo. */
export async function showUpdate(): Promise<boolean> {
  if (!release) return false;
  const { version, notes } = release;
  const header = [pc.bold(`Novidades do KINO ${version}`), '', ...(notes.length > 0 ? notes : ['Melhorias e correções.']).map((note) => `  • ${note}`)];
  const answer = await choose<'now' | 'later'>('Atualizar agora?', [{ value: 'now', name: 'Atualizar' }, { value: 'later', name: 'Depois' }], { header });
  if (answer !== 'now') return false;
  clearScreen();
  releaseKeyboard();
  const { status } = spawnSync(process.execPath, [LAUNCHER, 'atualizar'], { stdio: 'inherit' });
  if (status !== 0) {
    notice(errorLine('A atualização não terminou. Feche o KINO e rode: kino atualizar'));
    return false;
  }
  notice(successLine(`KINO ${version} instalado. Abra de novo com: kino`));
  return true;
}
