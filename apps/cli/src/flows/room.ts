import { normalizeRoomCode, type RoomGuest, type RoomHost } from '@kino/engine';
import os from 'node:os';
import pc from 'picocolors';
import type { Ctx } from '../context.js';
import { ask, BACK, choose, liveScreen, notice, setStatusLine } from '../ui/prompt.js';
import { columns, errorLine, withSpinner } from '../ui/term.js';
import { runPlayer } from './player.js';
import { activityText, peopleLines, roomLine } from './roomText.js';

function defaultName(): string {
  try {
    return os.userInfo().username;
  } catch {
    return 'Convidado';
  }
}

async function askName(given: string | undefined): Promise<string | typeof BACK> {
  return given?.trim() || ask('Seu nome na sala', { default: defaultName() });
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

export async function hostRoom(ctx: Ctx, givenName?: string): Promise<void> {
  const name = await askName(givenName);
  if (name === BACK) return;
  const room = await withSpinner('Abrindo a sala…', ctx.engine.createRoom(name));
  setStatusLine(() => (ctx.engine.room === room ? roomLine(room.view, columns() - 1) : null));
  await lobby(ctx, room);
}

/** Mostra o código e quem já entrou. Sair daqui mantém a sala aberta. */
async function lobby(ctx: Ctx, room: RoomHost): Promise<void> {
  const key = await liveScreen(
    () => [
      `Código da sala: ${pc.bold(pc.cyan(room.code))}`,
      pc.dim(`Quem for assistir junto roda: kino entrar ${room.code}`),
      '',
      'Na sala',
      ...peopleLines(room.view),
      '',
      pc.dim('enter escolher o que assistir · x fechar a sala'),
    ],
    ['return', 'x'],
  );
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
  const name = await askName(givenName);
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
    lastActivity = activityText(activity);
  });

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
          pc.dim(canReopen ? 'O player foi fechado, mas a sala continua assistindo.' : 'Esperando quem criou a sala escolher o que assistir.'),
          '',
          'Na sala',
          ...peopleLines(room.view),
          '',
          pc.dim(lastActivity),
          pc.dim(`${canReopen ? 'r voltar a assistir · ' : ''}q sair da sala`),
        ],
        canReopen ? ['q', 'r'] : ['q'],
        wake.signal,
      );
      if (key === 'q' || key === BACK) return;
      if (key === 'r') {
        dismissed = false;
        room.reopen();
      }
    }
  } finally {
    await ctx.engine.leaveRoom();
  }
}
