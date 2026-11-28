import type { InstalledAddon } from '@kino/shared';
import pc from 'picocolors';
import { CliError, type Ctx } from '../context.js';
import { ask, BACK, choose, notice } from '../ui/prompt.js';
import { errorLine, renderTable, successLine, withSpinner } from '../ui/term.js';

const RESOURCE_PT: Record<string, string> = {
  catalog: 'catálogos',
  meta: 'metadados',
  stream: 'streams',
  subtitles: 'legendas',
  addon_catalog: 'addons',
};

function resources(addon: InstalledAddon): string {
  const names = addon.manifest.resources.map((r) => (typeof r === 'string' ? r : r.name));
  return [...new Set(names)].map((n) => RESOURCE_PT[n] ?? n).join(', ');
}

export function printAddons(ctx: Ctx): void {
  const addons = ctx.engine.addons.list();
  if (ctx.flags.json) {
    console.log(JSON.stringify(addons, null, 2));
    return;
  }
  const rows = addons.map((addon, i) => ({ addon, n: i + 1 }));
  const lines = renderTable(rows, [
    { header: '#', width: 2, align: 'right', get: (r) => String(r.n) },
    { header: 'ADDON', width: 22, get: (r) => r.addon.manifest.name + (r.addon.protected ? ' *' : '') },
    { header: 'VERSÃO', width: 8, get: (r) => r.addon.manifest.version },
    { header: 'RECURSOS', width: 28, get: (r) => resources(r.addon) },
    { header: 'URL', width: 'flex', get: (r) => r.addon.transportUrl },
  ]);
  console.log(lines.join('\n'));
  if (addons.some((a) => a.protected)) console.log(pc.dim('\n* addon padrão, não pode ser removido'));
}

export async function addAddon(ctx: Ctx, url: string, print: (line: string) => void = console.log): Promise<void> {
  const addon = await withSpinner('Instalando addon…', ctx.engine.addons.install(url));
  print(successLine(`${pc.bold(addon.manifest.name)} ${addon.manifest.version} instalado (${resources(addon)}).`));
}

/** Remove por URL, número da lista (`kino addons`) ou nome. */
export async function removeAddon(ctx: Ctx, target: string, print: (line: string) => void = console.log): Promise<void> {
  const addons = ctx.engine.addons.list();
  const index = /^\d+$/.test(target) ? Number(target) - 1 : -1;
  const addon =
    addons[index] ??
    addons.find((a) => a.transportUrl === target || a.manifest.id === target) ??
    addons.find((a) => a.manifest.name.toLowerCase() === target.toLowerCase());
  if (!addon) throw new CliError(`Addon "${target}" não encontrado. Veja a lista com: kino addons`);
  await ctx.engine.addons.remove(addon.transportUrl);
  print(successLine(`${addon.manifest.name} removido.`));
}

export async function manageAddons(ctx: Ctx): Promise<void> {
  for (;;) {
    const addons = ctx.engine.addons.list();
    const picked = await choose('Addons', [
      ...addons.map((a) => ({
        value: a.transportUrl,
        name: `${pc.bold(a.manifest.name)} ${pc.dim(`v${a.manifest.version} · ${resources(a)}`)}`,
        description: a.manifest.description,
      })),
      { value: '__add', name: pc.cyan('+ Instalar addon') },
      { value: '__back', name: pc.dim('← Voltar') },
    ]);
    if (picked === BACK || picked === '__back') return;

    if (picked === '__add') {
      const url = await ask('URL do manifest.json (stremio:// também serve)');
      if (url === BACK) continue;
      try {
        await addAddon(ctx, url, notice);
      } catch (err) {
        notice(errorLine((err as Error).message));
      }
      continue;
    }

    const addon = addons.find((a) => a.transportUrl === picked);
    if (!addon) continue;
    if (addon.protected) {
      notice(pc.dim(`${addon.manifest.name} é o addon padrão e não pode ser removido.`));
      continue;
    }
    const action = await choose(addon.manifest.name, [
      { value: 'remove', name: pc.red('Remover') },
      { value: 'back', name: pc.dim('← Voltar') },
    ]);
    if (action === 'remove') {
      try {
        await removeAddon(ctx, addon.transportUrl, notice);
      } catch (err) {
        notice(errorLine((err as Error).message));
      }
    }
  }
}
