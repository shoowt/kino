import { FriendError, type Friend, type FriendInvite } from '@kino/engine';
import os from 'node:os';
import pc from 'picocolors';
import { CliError, type Ctx } from '../context.js';
import { ask, BACK, choose, liveScreen, notice, setStatusLine } from '../ui/prompt.js';
import { columns, errorLine, fit, successLine, withSpinner } from '../ui/term.js';
import { hostRoom, joinRoom } from './room.js';
import { onRelease } from './update.js';

/** Tempo para um pedido chegar a quem está com o KINO aberto. */
const DELIVERY_TIMEOUT_MS = 12_000;

/** A tela do convite já está aberta: o aviso no topo seria repetido. */
let answering = false;

export function systemName(): string {
  try {
    return os.userInfo().username;
  } catch {
    return 'Convidado';
  }
}

function label(friend: Friend): string {
  return friend.name ?? `Código …${friend.code.slice(-6)}`;
}

function inviteText(invite: FriendInvite): string {
  return `${invite.name} te chamou para assistir junto`;
}

/** Fica online em segundo plano e avisa no topo das telas quando alguém chama. */
export function startFriends(ctx: Ctx): void {
  const { friends } = ctx.engine;
  setStatusLine('friends', () => {
    const invite = answering ? undefined : friends.invites[0];
    return invite ? pc.yellow(fit(`${inviteText(invite)} · volte ao menu inicial para responder`, columns() - 1)) : null;
  });
  void friends.start().catch(() => undefined);
}

export function pendingRequests(ctx: Ctx): number {
  return ctx.engine.friends.list.filter((f) => f.status === 'received').length;
}

/** Aborta quando chega um convite, pedido ou versão nova, para o menu aberto mostrar na hora. */
export function wakeOnNews(ctx: Ctx): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const wake = (): void => controller.abort();
  const offs = [ctx.engine.friends.on('invite', wake), ctx.engine.friends.on('request', wake), onRelease(wake)];
  return { signal: controller.signal, dispose: () => offs.forEach((off) => off()) };
}

/** Pergunta sobre cada convite pendente. Retorna `true` se mostrou alguma tela. */
export async function answerInvites(ctx: Ctx): Promise<boolean> {
  const { friends, room } = ctx.engine;
  const invite = friends.invites[0];
  if (!invite) return false;
  const gone = new AbortController();
  const off = friends.on('change', () => {
    if (!friends.invites.some((i) => i.key === invite.key && i.roomCode === invite.roomCode)) gone.abort();
  });
  let answer: 'join' | 'decline' | typeof BACK;
  answering = true;
  try {
    answer = await choose(
      inviteText(invite),
      [
        { value: 'join' as const, name: 'Entrar na sala', description: room ? 'A sala que você abriu será fechada.' : undefined },
        { value: 'decline' as const, name: 'Agora não' },
      ],
      { signal: gone.signal },
    );
  } finally {
    answering = false;
    off();
  }
  if (gone.signal.aborted) {
    notice(pc.dim(`A sala de ${invite.name} foi fechada.`));
    return true;
  }
  friends.answerInvite(invite.key, answer !== 'join');
  if (answer === 'join') await joinRoom(ctx, invite.roomCode, friends.name ?? systemName());
  return true;
}

/** Na primeira vez, pede o apelido e cria a identidade. */
async function ensureName(ctx: Ctx, given?: string): Promise<boolean> {
  const { friends } = ctx.engine;
  if (friends.name) return true;
  const name = given?.trim() || (await ask('Seu apelido (é o que seus amigos vão ver)', { default: systemName() }));
  if (name === BACK) return false;
  await friends.setName(name);
  return true;
}

function row(friend: Friend, invites: FriendInvite[]): string {
  const name = label(friend);
  if (invites.some((i) => i.key === friend.key)) return `${pc.yellow('●')} ${name}  ${pc.yellow('te chamou para assistir')}`;
  if (friend.status === 'received') return `${pc.yellow('+')} ${name}  ${pc.yellow('quer ser seu amigo')}`;
  if (friend.status === 'sent') return pc.dim(`… ${name}  esperando aceitar`);
  return friend.online ? `${pc.green('●')} ${name}  ${pc.green('online')}` : pc.dim(`○ ${name}  offline`);
}

/** Tela "Amigos": a lista se atualiza sozinha. */
export async function friendsMenu(ctx: Ctx, givenName?: string): Promise<void> {
  if (!(await ensureName(ctx, givenName))) return;
  const { friends } = ctx.engine;
  startFriends(ctx);
  // Guarda a pessoa, não a posição: a ordem muda quando alguém entra ou sai.
  let selected: string | null = null;

  const position = (list: Friend[]): number => Math.max(0, list.findIndex((f) => f.key === selected));
  const move = (step: number): void => {
    const { list } = friends;
    if (list.length > 0) selected = list[(position(list) + step + list.length) % list.length]!.key;
  };

  for (;;) {
    const key = await liveScreen(
      () => {
        const { list, invites } = friends;
        const at = position(list);
        // Em listas longas, mostra só o trecho em volta da seleção.
        const size = Math.max(5, (process.stdout.rows ?? 24) - 12);
        const from = Math.max(0, Math.min(at - Math.floor(size / 2), list.length - size));
        return [
          `Amigos de ${pc.bold(friends.name ?? '')}${friends.visible ? '' : pc.yellow('  você está aparecendo offline')}`,
          '',
          ...(list.length > 0
            ? list.slice(from, from + size).map((f, i) => `${from + i === at ? pc.cyan('›') : ' '} ${row(f, invites)}`)
            : [pc.dim('  Ninguém ainda. Passe o seu código (c) ou adicione o de alguém (a).')]),
          '',
          pc.dim(`${list.length > 0 ? '↑↓ navegar · enter escolher · ' : ''}a adicionar · c meu código`),
          pc.dim(`o ${friends.visible ? 'aparecer offline' : 'ficar online'} · esc voltar`),
        ];
      },
      ['return', 'a', 'c', 'o'],
      undefined,
      { up: () => move(-1), down: () => move(1) },
    );
    if (key === BACK || key === null) return;

    try {
      if (key === 'a') {
        const code = await ask('Código do seu amigo');
        if (code !== BACK) await addFriend(ctx, code, undefined, notice);
      } else if (key === 'c') await showCode(ctx);
      else if (key === 'o') await withSpinner('Um instante…', friends.setVisible(!friends.visible));
      else {
        const { list } = friends;
        const friend = list[position(list)];
        if (friend) await openFriend(ctx, friend);
      }
    } catch (err) {
      if ((err as Error).name === 'QuitSignal') throw err;
      notice(errorLine((err as Error).message));
    }
  }
}

async function openFriend(ctx: Ctx, friend: Friend): Promise<void> {
  const { friends } = ctx.engine;
  if (friends.invites.some((i) => i.key === friend.key)) {
    await answerInvites(ctx);
    return;
  }
  const name = label(friend);
  const back = { value: 'back' as const, name: pc.dim('← Voltar') };

  if (friend.status === 'received') {
    const answer = await choose(`${name} quer ser seu amigo`, [
      { value: 'accept' as const, name: 'Aceitar', description: `Confira se o código termina em ${friend.code.slice(-6)}.` },
      { value: 'remove' as const, name: 'Recusar', description: 'Essa pessoa não poderá pedir de novo.' },
      back,
    ]);
    if (answer === 'accept') {
      friends.accept(friend.key);
      notice(successLine(`${name} agora é seu amigo.`));
    } else if (answer === 'remove') friends.remove(friend.key);
    return;
  }

  const answer = await choose(name, [
    ...(friend.online ? [{ value: 'invite' as const, name: 'Chamar para assistir junto' }] : []),
    friend.status === 'sent'
      ? { value: 'remove' as const, name: 'Cancelar pedido' }
      : { value: 'remove' as const, name: pc.red('Remover amigo'), description: 'Para voltar a ser amigo, será preciso adicionar o código de novo.' },
    back,
  ]);
  if (answer === 'invite') await hostRoom(ctx, friends.name ?? undefined, friend);
  else if (answer === 'remove') {
    friends.remove(friend.key);
    notice(pc.dim(friend.status === 'sent' ? 'Pedido cancelado.' : `${name} foi removido.`));
  }
}

async function showCode(ctx: Ctx): Promise<void> {
  const code = await ctx.engine.friends.code();
  await liveScreen(
    () => [
      'Seu código de amigo',
      '',
      pc.bold(pc.cyan(code)),
      '',
      pc.dim('Copie e mande para quem você quer adicionar. Ele é sempre o mesmo.'),
      pc.dim('A pessoa abre Amigos no KINO, aperta a e cola.'),
      '',
      pc.dim('enter voltar'),
    ],
    ['return'],
  );
}

export async function addFriend(ctx: Ctx, code: string, givenName?: string, print: (line: string) => void = console.log): Promise<void> {
  const { friends } = ctx.engine;
  if (!friends.name) await friends.setName(givenName?.trim() || systemName());
  startFriends(ctx);
  const { key, accepted } = await friends.add(code).catch((err: unknown) => {
    throw err instanceof FriendError ? new CliError(err.message) : err;
  });
  if (accepted) {
    print(successLine('Vocês agora são amigos.'));
    return;
  }
  if (!friends.visible) {
    print(successLine('Pedido guardado. Ele será enviado quando você voltar a ficar online.'));
    return;
  }
  const delivered = await withSpinner('Enviando o pedido…', friends.delivered(key, DELIVERY_TIMEOUT_MS));
  print(
    delivered
      ? successLine('Pedido enviado. A pessoa fica online na sua lista quando aceitar.')
      : successLine('Pedido guardado. Ele chega quando vocês dois estiverem com o KINO aberto.'),
  );
}

/** `kino amigos` sem terminal interativo, com --list ou --json. */
export async function printFriends(ctx: Ctx): Promise<void> {
  const { friends } = ctx.engine;
  await withSpinner('Procurando seus amigos…', friends.settle(8_000));
  const { list } = friends;
  if (ctx.flags.json) {
    console.log(JSON.stringify(list, null, 2));
    return;
  }
  if (list.length === 0) console.log(pc.dim('Nenhum amigo ainda. Veja o seu código com: kino amigos codigo'));
  for (const [i, friend] of list.entries()) console.log(`${String(i + 1).padStart(2)}  ${row(friend, [])}`);
}

export async function friendsCommand(ctx: Ctx, args: string[], name: string | undefined, interactive: boolean): Promise<void> {
  const { friends } = ctx.engine;
  const [sub, ...rest] = args;
  switch (sub) {
    case undefined:
      if (interactive) await friendsMenu(ctx, name);
      else await printFriends(ctx);
      return;
    case 'list':
    case 'ls':
      await printFriends(ctx);
      return;
    case 'add':
    case 'adicionar':
      if (rest.length === 0) throw new CliError('Informe o código: kino amigos add <código>');
      await addFriend(ctx, rest.join(''), name);
      return;
    case 'codigo':
    case 'código':
    case 'code':
      if (!friends.name) await friends.setName(name?.trim() || systemName());
      console.log(await friends.code());
      return;
    case 'nome':
    case 'name':
      if (rest.length === 0) throw new CliError('Informe o apelido: kino amigos nome <apelido>');
      await friends.setName(rest.join(' '));
      console.log(successLine(`Seu apelido agora é ${friends.name}.`));
      return;
    case 'remover':
    case 'remove':
    case 'rm': {
      const target = rest.join(' ').toLowerCase();
      if (!target) throw new CliError('Informe quem: kino amigos remover <nome>');
      const matches = friends.list.filter((f) => f.name?.toLowerCase() === target || f.code.toLowerCase() === target);
      if (matches.length === 0) throw new CliError(`"${rest.join(' ')}" não está na sua lista. Veja com: kino amigos`);
      if (matches.length > 1) throw new CliError('Há mais de uma pessoa com esse nome. Remova pelo menu: kino amigos');
      friends.remove(matches[0]!.key);
      console.log(successLine(`${label(matches[0]!)} foi removido.`));
      return;
    }
    default:
      throw new CliError(`Subcomando desconhecido: amigos ${sub}`);
  }
}
