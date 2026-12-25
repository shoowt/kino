import type { FriendView } from '../api.js';
import { $, call, esc, message } from './lib.js';
import { actions, attempt, forms, go, live, place, say, screens, tint, view } from './shell.js';

/* ---------- poltronas ---------- */

interface Seat {
  name?: string;
  note?: string;
  classes?: string;
  call?: string;
}

/** Cor fixa para cada pessoa. */
function color(name: string): number {
  let sum = 0;
  for (const char of name) sum = (sum * 31 + char.codePointAt(0)!) % 360;
  return sum;
}

const initial = (name: string): string => [...name.trim()][0]?.toUpperCase() ?? '?';

function seat({ name, note, classes = '', call: key }: Seat): string {
  const head = name && !classes.includes('empty') ? `<span class="head" style="--p:${color(name)}">${esc(initial(name))}</span>` : '';
  const text = classes.includes('empty') ? '' : esc((name ?? '').length > 10 ? `${name!.slice(0, 9)}…` : name);
  const body = `${head}<span class="back">${text}${note ? `<small>${esc(note)}</small>` : ''}</span>`;
  return key ? `<button class="seat ${classes}" data-do="call" data-arg="${key}" aria-label="Chamar ${esc(name)}">${body}</button>` : `<div class="seat ${classes}" title="${esc(name)}">${body}</div>`;
}

const STATUS: Record<string, string> = { loading: 'carregando', buffering: 'carregando', failed: 'não abriu', idle: '', ready: '' };
let seated = new Set<string>();

/** Quem está na sala e os amigos que podem ser chamados. */
export function roomSeats(): string {
  const { room, friends } = live.world;
  const people = room?.people ?? [];
  const names = new Set(people.map((p) => p.name));
  const seats = people.map((p) => seat({ name: p.name, note: STATUS[p.status], classes: seated.size > 0 && !seated.has(p.name) ? 'come' : '' }));
  if (!room) seats.push(seat({ name: friends.name ?? 'Você' }));
  seated = names;
  const others = friends.list.filter((f) => f.status === 'friend' && f.online && !names.has(f.name)).slice(0, Math.max(0, 8 - people.length));
  for (const friend of others) {
    seats.push(seat({ name: friend.name, note: friend.calling ? `chamando ${friend.name}` : `Chamar ${friend.name}`, classes: 'empty', call: friend.calling ? undefined : friend.key }));
  }
  return `<div class="seats">${seats.join('')}</div>`;
}

let paintedRow = '';
/** Rodapé: o que está tocando, os amigos e a sala. */
export function paintRow(): void {
  const row = $('#row')!;
  row.hidden = place.screen === 'room';
  if (row.hidden) return;
  const { room, friends, stage } = live.world;
  const names = new Set(room?.people.map((p) => p.name));
  const mates = friends.list.filter((f) => f.status === 'friend');
  const online = mates.filter((f) => f.online);
  const seats = mates.slice(0, stage ? 3 : 6).map((f) =>
    names.has(f.name)
      ? seat({ name: f.name, note: 'na sala' })
      : f.online
        ? seat({ name: f.name, note: f.calling ? 'chamando' : 'chamar', call: f.calling ? undefined : f.key })
        : seat({ name: f.name, note: 'fora', classes: 'away' }),
  );
  const others = room ? room.people.length - 1 : 0;
  const text = room
    ? others > 0
      ? `Sala aberta com mais ${others === 1 ? 'uma pessoa' : `${others} pessoas`}`
      : 'Sala aberta, só você por enquanto'
    : online.length > 0
      ? 'Chame um amigo online e a sala abre sozinha.'
      : mates.length > 0
        ? 'Nenhum amigo online agora.'
        : 'Assista junto com quem está longe. Abra uma sala e mande o código.';
  const player = stage
    ? `<div class="mini-player"><button class="thumb" data-video="mini" data-do="room" aria-label="Voltar ao player" ${stage.art ? `style="background-image:url('${esc(stage.art)}')"` : ''}></button>
      <div><b>${esc(stage.title)}</b><button class="quiet" data-do="room">Voltar ao player</button></div></div>`
    : '';
  const html = `${player}<div class="seats">${seat({ name: friends.name ?? 'Você' })}${seats.join('')}</div>${stage ? '<p class="say"></p>' : `<p class="say">${text}</p>`}
    <div class="acts">${room ? '<button class="main" data-do="room">Voltar à sala</button>' : '<button class="quietline" data-do="ask-join">Entrar com código</button><button class="quietline" data-do="open-room">Abrir sala</button>'}</div>`;
  if (html === paintedRow) return;
  paintedRow = html;
  row.innerHTML = html;
}

/* ---------- convites ---------- */

let paintedInvites = '';
export function paintInvites(): void {
  const { invites, list } = live.world.friends;
  const html = invites
    .map((i) => `<div>${esc(i.name)} te chamou para assistir<button class="main" data-do="answer-yes" data-arg="${i.key}">Entrar</button><button class="quiet" data-do="answer-no" data-arg="${i.key}">Agora não</button></div>`)
    .join('');
  if (html !== paintedInvites) $('#invites')!.innerHTML = paintedInvites = html;
  const waiting = list.filter((f) => f.status === 'received').length;
  const badge = $('#requests')!;
  badge.hidden = waiting === 0;
  badge.textContent = String(waiting);
}

/* ---------- janelas de pergunta ---------- */

const dialog = $<HTMLDialogElement>('#dialog')!;

function ask(form: string, title: string, fields: string, button: string): void {
  dialog.innerHTML = `<form data-form="${form}"><h2 id="dialog-title">${title}</h2>${fields}<p class="wrong" role="alert" hidden></p>
    <div class="acts"><button class="main">${button}</button><button type="button" class="quietline" data-do="close-dialog">Cancelar</button></div></form>`;
  dialog.showModal();
  dialog.querySelector('input')?.select();
}

/** Executa o formulário da janela; a falha aparece nela mesma. */
async function submit(form: HTMLFormElement, action: () => Promise<unknown>): Promise<void> {
  const button = form.querySelector<HTMLButtonElement>('.main')!;
  const wrong = form.querySelector<HTMLElement>('.wrong')!;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Um instante';
  wrong.hidden = true;
  try {
    await action();
    if (form.isConnected) dialog.close();
  } catch (err) {
    wrong.textContent = message(err);
    wrong.hidden = false;
    button.disabled = false;
    button.textContent = label;
  }
}

const NAME_KEY = 'nome-na-sala';
const myName = (): string | null => live.world.friends.name ?? localStorage.getItem(NAME_KEY);
const nameField = (): string =>
  live.world.friends.name ? '' : `<label>Seu nome na sala<input name="name" maxlength="24" autocomplete="off" required value="${esc(myName() ?? live.world.suggestedName)}"></label>`;

function givenName(form: HTMLFormElement): string {
  const typed = (new FormData(form).get('name') as string | null)?.trim();
  if (typed) localStorage.setItem(NAME_KEY, typed);
  return typed || myName() || live.world.suggestedName;
}

actions['close-dialog'] = () => dialog.close();
actions['ask-join'] = () =>
  ask('join', 'Entrar em uma sala', `<label>Código que te mandaram<input name="code" autocomplete="off" spellcheck="false" required placeholder="ABCDE-23456"></label>${nameField()}`, 'Entrar');
forms.join = (form) => submit(form, () => call('joinRoom', String(new FormData(form).get('code')), givenName(form)));
actions['open-room'] = async (_arg, button) => {
  if (!live.world.friends.name) {
    ask('room', 'Abrir uma sala', `<p>Você recebe um código para mandar a quem vai assistir junto.</p>${nameField()}`, 'Abrir sala');
    return;
  }
  (button as HTMLButtonElement).disabled = true;
  say('Abrindo a sala');
  if (await attempt(() => call('openRoom', live.world.friends.name!))) go('room');
  (button as HTMLButtonElement).disabled = false;
};
forms.room = (form) =>
  submit(form, async () => {
    await call('openRoom', givenName(form));
    go('room');
  });

actions.call = async (key) => {
  const friend = live.world.friends.list.find((f) => f.key === key);
  if (!friend) return;
  say(live.world.room ? `Chamando ${friend.name}` : `Abrindo a sala e chamando ${friend.name}`);
  await attempt(() => call('call', key));
};
actions['answer-yes'] = async (key) => {
  say('Entrando na sala');
  await attempt(() => call('answer', key, true));
};
actions['answer-no'] = (key) => attempt(() => call('answer', key, false));

/* ---------- tela de amigos ---------- */

let code = '';

function friendRow(friend: FriendView): string {
  const { room } = live.world;
  const inRoom = room?.people.some((p) => p.name === friend.name) ?? false;
  const status =
    friend.status === 'received'
      ? `Quer ser seu amigo. Confira se o código termina em ${friend.tail}.`
      : friend.status === 'sent'
        ? 'Esperando aceitar'
        : inRoom
          ? 'Na sala com você'
          : friend.online
            ? 'Online'
            : 'Fora';
  const buttons =
    friend.status === 'received'
      ? `<button class="main" data-do="accept" data-arg="${friend.key}">Aceitar</button><button class="quiet" data-do="unfriend" data-arg="${friend.key}">Recusar</button>`
      : `${friend.online && !inRoom ? `<button class="quietline" data-do="call" data-arg="${friend.key}" ${friend.calling ? 'disabled' : ''}>${friend.calling ? 'Chamando' : 'Chamar'}</button>` : ''}
         <button class="quiet" data-do="unfriend" data-arg="${friend.key}">${friend.status === 'sent' ? 'Cancelar pedido' : 'Remover'}</button>`;
  return `<li><span class="head ${friend.online || friend.status === 'received' ? '' : 'away'}" style="--p:${color(friend.name)}">${esc(initial(friend.name))}</span>
    <div><b>${esc(friend.name)}</b><span>${esc(status)}</span></div><div class="acts">${buttons}</div></li>`;
}

function friendList(): string {
  const { list } = live.world.friends;
  return list.length > 0 ? list.map(friendRow).join('') : '<li style="display:block" class="muted">Ninguém ainda. Mande o seu código ou cole o de alguém.</li>';
}

async function loadCode(): Promise<void> {
  code = await call('friendCode').catch(() => '');
  const element = $('.mycode');
  if (element) element.textContent = code;
}

screens.friends = {
  render() {
    void tint(null);
    const { friends, suggestedName } = live.world;
    if (!friends.name) {
      view.innerHTML = `<section class="page"><h1>Amigos</h1><p>Sem cadastro e sem senha: você recebe um código, troca com seus amigos e vê quando eles estão online para chamar.</p>
        <form class="field" data-form="nickname"><label class="sr" for="nickname">Seu apelido</label><input id="nickname" name="name" maxlength="24" autocomplete="off" required value="${esc(suggestedName)}"><button class="main">Usar este apelido</button></form></section>`;
      return;
    }
    if (!code) void loadCode();
    view.innerHTML = `<section class="page"><h1>Amigos</h1>
      <ul class="lines" id="friend-list">${friendList()}</ul>
      <h2>Adicionar alguém</h2><form class="field" data-form="add-friend"><label class="sr" for="friend-code">Código do seu amigo</label><input id="friend-code" name="code" autocomplete="off" spellcheck="false" required placeholder="Cole o código do seu amigo"><button class="main">Adicionar</button></form>
      <h2>Seu código</h2><div class="pair"><p class="mycode">${esc(code)}</p><button class="quietline" data-do="copy-code">Copiar</button></div>
      <p class="muted" style="margin-top:8px">Mande para quem você quer adicionar. Ele é sempre o mesmo.</p>
      <h2>Seu apelido</h2><form class="field" data-form="nickname"><label class="sr" for="nickname">Seu apelido</label><input id="nickname" name="name" maxlength="24" autocomplete="off" required value="${esc(friends.name)}"><button class="quietline">Salvar</button></form>
      <h2>Aparecer online</h2><p class="muted" id="visible-text"></p><button class="quietline" id="visible" data-do="visible" style="margin-top:12px"></button></section>`;
    this.update!();
  },
  update() {
    const list = $('#friend-list');
    if (!list) {
      if (live.world.friends.name) this.render();
      return;
    }
    const html = friendList();
    if (list.dataset.html !== html) {
      list.dataset.html = html;
      list.innerHTML = html;
    }
    const { visible } = live.world.friends;
    $('#visible-text')!.textContent = visible ? 'Seus amigos veem quando o KINO está aberto.' : 'Ninguém vê que você está aqui, e você não vê seus amigos.';
    $('#visible')!.textContent = visible ? 'Aparecer offline' : 'Ficar online';
  },
};

actions.friends = () => go('friends');
actions['copy-code'] = async () => {
  await call('copy', code);
  say('Código copiado');
};
actions.accept = (key) => attempt(() => call('acceptFriend', key));
actions.unfriend = (key) => {
  const friend = live.world.friends.list.find((f) => f.key === key);
  if (friend?.status !== 'friend') return attempt(() => call('removeFriend', key));
  ask('unfriend', `Remover ${esc(friend.name)}?`, `<p>Para voltar a ser amigos, vai ser preciso adicionar o código de novo.</p><input type="hidden" name="key" value="${key}">`, 'Remover');
};
forms.unfriend = (form) => submit(form, () => call('removeFriend', String(new FormData(form).get('key'))));
actions.visible = async (_arg, button) => {
  (button as HTMLButtonElement).disabled = true;
  await attempt(() => call('setVisible', !live.world.friends.visible));
  (button as HTMLButtonElement).disabled = false;
};
forms.nickname = (form) =>
  attempt(async () => {
    const first = !live.world.friends.name;
    await call('setName', String(new FormData(form).get('name')).trim());
    if (!first) say('Apelido salvo');
  });
forms['add-friend'] = async (form) => {
  const button = form.querySelector('button')!;
  button.disabled = true;
  say('Enviando o pedido');
  await attempt(async () => {
    say(await call('addFriend', String(new FormData(form).get('code'))));
    form.reset();
  });
  button.disabled = false;
};
