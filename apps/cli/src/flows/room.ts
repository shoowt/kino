import { normalizeRoomCode, type Friend, type RoomGuest, type RoomHost, type RoomView } from '@kino/engine';
import pc from 'picocolors';
import type { Ctx } from '../context.js';
import { ask, BACK, choose, liveScreen, notice, setStatusLine } from '../ui/prompt.js';
import { columns, errorLine, withSpinner } from '../ui/term.js';
import { startFriends, systemName } from './friends.js';
import { createLinkInput, playQueue, queueLines, removeFromQueue } from './links.js';
import { runPlayer } from './player.js';
import { activityText, peopleLines, roomLine } from './roomText.js';

/** Quem usa os amigos já tem um apelido e não precisa informar o nome de novo. */
async function askName(ctx: Ctx, given: string | undefined): Promise<string | typeof BACK> {
  return given?.trim() || ctx.engine.friends.name || ask('Seu nome na sala', { default: systemName() });
}

/** A tela transmitida abre no navegador, porque o terminal não mostra vídeo. */
function shareLines({ engine }: Ctx, { share, people }: RoomView): string[] {
  if (!share) return [];
  const name = people.find((p) => p.id === share.by)?.name ?? 'Alguém';
  const url = engine.shareTab?.url;
  return [
    pc.yellow(`${name} está transmitindo: ${share.title}`),
    pc.dim('A imagem abre no seu navegador · v abrir de novo'),
    ...(url ? [pc.dim(`Se não abrir, copie: ${url}`)] : []),
    '',
  ];
}

/** Menu "Assistir junto": cria, entra ou mostra a sala já aberta. */
export async function roomMenu(ctx: Ctx, name?: string): Promise<void> {
  if (ctx.engine.room?.role === 'host') {
    await lobby(ctx, ctx.engine.room);
    return;
  }
  const action = await choose('Assistir junto', [
    { value: 'create', name: 'Criar uma sala', description: 'Você recebe um código para passar a quem vai assistir junto.' },
    { value: 'join', name: 'Entrar com um código' },
    { value: 'back', name: pc.dim('← Voltar') },
  ]);
  if (action === 'create') await hostRoom(ctx, name);
  else if (action === 'join') await joinRoom(ctx, undefined, name);
}

/** Abre uma sala, ou usa a que já está aberta, e chama `friend` para ela. */
export async function hostRoom(ctx: Ctx, givenName?: string, friend?: Friend): Promise<void> {
  if (friend && ctx.engine.room?.role === 'host') {
    await lobby(ctx, ctx.engine.room, friend);
    return;
  }
  const name = await askName(ctx, givenName);
  if (name === BACK) return;
  startFriends(ctx);
  const room = await withSpinner('Abrindo a sala…', ctx.engine.createRoom(name));
  setStatusLine('room', () => (ctx.engine.room === room ? roomLine(room.view, columns() - 1) : null));
  await lobby(ctx, room, friend);
}

/** Mostra o código e quem já entrou. Sair daqui mantém a sala aberta. */
async function lobby(ctx: Ctx, room: RoomHost, friend?: Friend): Promise<void> {
  const { friends } = ctx.engine;
  let news = '';
  const call = (target: Friend): void => {
    try {
      friends.invite(target.key, room.code);
      news = `Convite enviado para ${target.name}.`;
    } catch (err) {
      news = (err as Error).message;
    }
  };
  const off = friends.on('declined', (name) => {
    news = `${name} não pode agora.`;
  });
  const { queue } = ctx.engine.playback;
  let added = new AbortController();
  const offAdded = queue.on('added', () => added.abort());
  const links = createLinkInput(ctx, (text) => {
    news = text;
  });
  const watchShare = (): void => {
    if (room.view.share) ctx.engine.shareTab?.open();
  };
  if (friend) call(friend);

  let key: 'return' | 'x' | 'c' | 'p' | 'd' | typeof BACK | null;
  try {
    for (;;) {
      added = new AbortController();
      key = await liveScreen(
        () => [
          `Código da sala: ${pc.bold(pc.cyan(room.code))}`,
          pc.dim(`Quem for assistir junto roda: kino entrar ${room.code}`),
          '',
          'Na sala',
          ...peopleLines(room.view),
          '',
          ...shareLines(ctx, room.view),
          ...queueLines(ctx),
          ...(news ? [pc.yellow(news), ''] : []),
          pc.dim('cole um link para assistir (ou aperte u) · enter escolher filme ou série'),
          pc.dim(`${queue.items.length > 0 ? 'p tocar a fila · d tirar da fila · ' : ''}${friends.name ? 'c chamar amigo · ' : ''}x fechar a sala`),
        ],
        ['return', 'x', ...(friends.name ? (['c'] as const) : []), ...(queue.items.length > 0 ? (['p', 'd'] as const) : [])],
        added.signal,
        { v: watchShare },
        links,
      );
      // Nada está tocando aqui: um link novo, de qualquer pessoa da sala, começa na hora.
      if (key === null || key === 'p') {
        await playQueue(ctx);
        news = '';
        continue;
      }
      if (key === 'd') {
        await removeFromQueue(ctx);
        continue;
      }
      if (key !== 'c') break;
      const online = friends.list.filter((f) => f.online);
      if (online.length === 0) {
        news = 'Nenhum amigo online agora.';
        continue;
      }
      const picked = await choose('Chamar quem?', online.map((f) => ({ value: f, name: f.name ?? f.code })));
      if (picked !== BACK) call(picked);
    }
  } finally {
    off();
    offAdded();
    links.dispose();
  }
  if (key !== 'x') return;
  await withSpinner('Fechando a sala…', ctx.engine.leaveRoom());
  notice(pc.dim('■ Sala fechada.'));
}

export async function joinRoom(ctx: Ctx, givenCode?: string, givenName?: string): Promise<void> {
  let code = givenCode;
  while (code === undefined || !normalizeRoomCode(code)) {
    if (code !== undefined) notice(errorLine('Código inválido. Ele tem 10 letras e números, como ABCDE-23456.'));
    const typed = await ask('Código da sala');
    if (typed === BACK) return;
    code = typed;
  }
  const name = await askName(ctx, givenName);
  if (name === BACK) return;
  const room = await withSpinner('Entrando na sala…', ctx.engine.joinRoom(code, name));
  await followRoom(ctx, room);
}

/** Acompanha a sala: espera o anfitrião escolher e abre o painel do player a cada conteúdo. */
async function followRoom(ctx: Ctx, room: RoomGuest): Promise<void> {
  let ended = false;
  let wake = new AbortController();
  let lastActivity = '';
  /** O player foi fechado ou falhou: só reabre se o usuário pedir ou a sala trocar de conteúdo. */
  let dismissed = false;

  room.on('closed', (reason) => {
    ended = true;
    if (reason) notice(pc.yellow(reason));
    wake.abort();
  });
  room.on('media', () => {
    dismissed = false;
    wake.abort();
  });
  room.on('activity', (activity) => {
    // A transmissão já tem as próprias linhas, que somem quando ela acaba.
    lastActivity = activity.kind === 'share' ? '' : activityText(activity);
  });
  room.on('linkFailed', (reason) => {
    lastActivity = reason;
  });
  const links = createLinkInput(ctx, (text) => {
    lastActivity = text;
  });
  const watchShare = (): void => {
    if (room.view.share) ctx.engine.shareTab?.open();
  };

  try {
    while (!ended) {
      if (room.media && !dismissed) {
        const outcome = await runPlayer(ctx, room.media);
        if (outcome === 'stopped') return;
        dismissed = outcome !== 'room-changed';
        continue;
      }

      wake = new AbortController();
      const canReopen = room.media !== null;
      const key = await liveScreen(
        () => [
          room.view.connected ? `Você está na sala ${pc.bold(pc.cyan(room.code))}` : pc.yellow('Reconectando à sala…'),
          pc.dim(canReopen ? 'O player foi fechado, mas a sala continua assistindo.' : room.view.share ? 'A sala está vendo uma tela.' : 'Esperando quem criou a sala escolher o que assistir.'),
          '',
          'Na sala',
          ...peopleLines(room.view),
          '',
          ...shareLines(ctx, room.view),
          ...queueLines(ctx),
          pc.dim(lastActivity),
          pc.dim(`cole um link para pôr na fila (ou aperte u) · ${canReopen ? 'r voltar a assistir · ' : ''}${room.queue.length > 0 ? 'd tirar da fila · ' : ''}q sair da sala`),
        ],
        ['q', ...(canReopen ? (['r'] as const) : []), ...(room.queue.length > 0 ? (['d'] as const) : [])],
        wake.signal,
        { v: watchShare },
        links,
      );
      if (key === 'd') await removeFromQueue(ctx);
      if (key === 'q' || key === BACK) return;
      if (key === 'r') {
        dismissed = false;
        room.reopen();
      }
    }
  } finally {
    links.dispose();
    await ctx.engine.leaveRoom();
  }
}
