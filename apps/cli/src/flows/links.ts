import { linkRequest, type QueueItem } from '@kino/engine';
import pc from 'picocolors';
import type { Ctx } from '../context.js';
import { LinkInput } from '../ui/linkInput.js';
import { ask, BACK, choose, notice, setStatusLine } from '../ui/prompt.js';
import { columns, errorLine, fit, formatTime, successLine, withSpinner } from '../ui/term.js';
import { runPlayer } from './player.js';

const VISIBLE_ITEMS = 6;

export function isLink(text: string): boolean {
  return /^https?:\/\/\S+$/i.test(text.trim());
}

function count(n: number): string {
  return `${n} ${n === 1 ? 'vídeo' : 'vídeos'}`;
}

function addedText(items: QueueItem[]): string {
  return items.length === 1 ? `Na fila: ${items[0]!.title}` : `${count(items.length)} na fila`;
}

/** Campo de link que põe na fila e conta o andamento por `say`. */
export function createLinkInput(ctx: Ctx, say: (text: string, final: boolean) => void): LinkInput {
  return new LinkInput((link) => {
    const slow = ctx.engine.room?.role !== 'guest' && ctx.engine.links.needsDownload(link);
    say(`Procurando o vídeo…${slow ? ' Na primeira vez, o KINO baixa o suporte a esse site.' : ''}`, false);
    ctx.engine
      .addLink(link)
      .then((items) => {
        // Para convidados, a confirmação vem da sala.
        if (items.length > 0) say(addedText(items), true);
      })
      .catch((err: unknown) => say((err as Error).message, true));
  });
}

export function queueLines(ctx: Ctx): string[] {
  const { queue } = ctx.engine;
  if (queue.length === 0) return [];
  const width = columns() - 6;
  const rows = queue.slice(0, VISIBLE_ITEMS).map((item, i) => {
    const details = `  ${item.duration ? `${formatTime(item.duration)} · ` : ''}${item.by}`;
    return `  ${i + 1}. ${fit(item.title, Math.max(10, width - details.length))}${pc.dim(details)}`;
  });
  const rest = queue.length - VISIBLE_ITEMS;
  return ['Fila', ...rows, ...(rest > 0 ? [pc.dim(`  e mais ${count(rest)}`)] : []), ''];
}

/** Linha da fila no painel do player. */
export function queueSummary(ctx: Ctx, width: number): string {
  const [next, ...rest] = ctx.engine.queue;
  if (!next) return pc.dim(fit('Fila vazia · cole um link para ver em seguida', width));
  const more = rest.length > 0 ? ` (+${rest.length})` : '';
  return `${pc.dim('A seguir:')} ${fit(next.title, Math.max(10, width - 12 - more.length))}${pc.dim(more)}`;
}

/** Toca a fila a partir do primeiro. Os seguintes entram sozinhos. */
export async function playQueue(ctx: Ctx): Promise<void> {
  const item = ctx.engine.playback.queue.shift();
  if (item) await runPlayer(ctx, linkRequest(item));
}

export async function removeFromQueue(ctx: Ctx): Promise<void> {
  const picked = await choose('Tirar qual da fila?', [
    ...ctx.engine.queue.map((item) => ({ value: item.id, name: fit(item.title, columns() - 8), description: `Adicionado por ${item.by}` })),
    { value: '', name: pc.dim('← Voltar') },
  ]);
  if (picked !== BACK && picked) ctx.engine.removeLink(picked);
}

/** Abre um link pelo menu ou por `kino play <link>`. Se já havia uma fila, ela toca primeiro. */
export async function openLink(ctx: Ctx, given?: string): Promise<void> {
  const link = given ?? (await ask('Cole o link do vídeo'));
  if (link === BACK) return;
  setStatusLine('queue', () => {
    const { length } = ctx.engine.queue;
    return length > 0 ? pc.dim(`${count(length)} na fila`) : null;
  });
  const label = ctx.engine.links.needsDownload(link) ? 'Baixando o suporte a esse site (só na primeira vez)…' : 'Procurando o vídeo…';
  const items = await withSpinner(label, ctx.engine.addLink(link));
  if (ctx.engine.queue.length > items.length) notice(successLine(addedText(items)));
  await playQueue(ctx);
}

/** Tela da fila fora de uma sala: tocar, adicionar ou tirar. */
export async function queueMenu(ctx: Ctx): Promise<void> {
  if (ctx.engine.queue.length === 0) {
    await openLink(ctx);
    return;
  }
  const action = await choose(
    'Links',
    [
      { value: 'play', name: 'Tocar a fila' },
      { value: 'add', name: 'Adicionar um link' },
      { value: 'remove', name: 'Tirar da fila' },
      { value: 'back', name: pc.dim('← Voltar') },
    ],
    { header: queueLines(ctx).slice(0, -1) },
  );
  if (action === 'play') await playQueue(ctx);
  else if (action === 'remove') await removeFromQueue(ctx);
  else if (action === 'add') {
    const link = await ask('Cole o link do vídeo');
    if (link === BACK) return;
    try {
      notice(successLine(addedText(await withSpinner('Procurando o vídeo…', ctx.engine.addLink(link)))));
    } catch (err) {
      notice(errorLine((err as Error).message));
    }
    await queueMenu(ctx);
  }
}
