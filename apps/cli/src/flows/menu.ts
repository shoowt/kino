import pc from 'picocolors';
import { manageAddons } from '../commands/addons.js';
import { catalogs, search, showList } from '../commands/browse.js';
import type { Ctx } from '../context.js';
import { answerInvites, friendsMenu, pendingRequests, startFriends, wakeOnNews } from './friends.js';
import { isLink, openLink, queueMenu } from './links.js';
import { roomMenu } from './room.js';
import { newRelease, showUpdate, watchUpdates } from './update.js';
import { ask, BACK, choose, notice, Separator } from '../ui/prompt.js';
import { errorLine } from '../ui/term.js';

type MenuAction = 'search' | 'popular' | 'rated' | 'new' | 'catalogs' | 'links' | 'room' | 'friends' | 'addons' | 'update' | 'quit';

/** Menu principal (`kino` sem argumentos). */
export async function mainMenu(ctx: Ctx): Promise<void> {
  let last: MenuAction = 'search';
  startFriends(ctx);
  watchUpdates(ctx);

  for (;;) {
    try {
      if (await answerInvites(ctx)) continue;
    } catch (err) {
      if ((err as Error).name === 'QuitSignal') throw err;
      notice(errorLine((err as Error).message));
      continue;
    }
    const requests = pendingRequests(ctx);
    const wake = wakeOnNews(ctx);
    const action: MenuAction | typeof BACK = await choose<MenuAction>(
      'O que vamos assistir?',
      [
        { value: 'search', name: 'Buscar' },
        { value: 'popular', name: 'Populares' },
        { value: 'rated', name: 'Mais bem avaliados' },
        { value: 'new', name: 'Lançamentos' },
        { value: 'catalogs', name: 'Outros catálogos' },
        { value: 'links', name: `Abrir link${ctx.engine.queue.length > 0 ? pc.dim(`  ${ctx.engine.queue.length} na fila`) : ''}` },
        { value: 'room', name: ctx.engine.room ? 'Sala aberta' : 'Assistir junto' },
        { value: 'friends', name: `Amigos${requests > 0 ? pc.yellow(`  ${requests} ${requests === 1 ? 'pedido novo' : 'pedidos novos'}`) : ''}` },
        new Separator(' '),
        { value: 'addons', name: 'Addons' },
        ...(newRelease() ? [{ value: 'update' as const, name: pc.yellow(`Novidades do KINO ${newRelease()!.version}`) }] : []),
        { value: 'quit', name: pc.dim('Sair') },
      ],
      { default: last, signal: wake.signal },
    );
    wake.dispose();
    if (action === BACK && wake.signal.aborted) continue;
    if (action === BACK || action === 'quit') return;
    last = action;

    try {
      switch (action) {
        case 'search': {
          const query = await ask('Buscar filme ou série');
          if (query === BACK) break;
          if (isLink(query)) await openLink(ctx, query);
          else await search(ctx, query, { limit: 20 });
          break;
        }
        case 'popular':
        case 'rated':
        case 'new':
          await showList(ctx, action, { limit: 100 });
          break;
        case 'catalogs':
          await catalogs(ctx, undefined, { limit: 100 });
          break;
        case 'links':
          await queueMenu(ctx);
          break;
        case 'room':
          await roomMenu(ctx);
          break;
        case 'friends':
          await friendsMenu(ctx);
          break;
        case 'addons':
          await manageAddons(ctx);
          break;
        case 'update':
          if (await showUpdate()) return;
          break;
      }
    } catch (err) {
      if ((err as Error).name === 'QuitSignal') throw err;
      notice(errorLine((err as Error).message));
    }
  }
}
