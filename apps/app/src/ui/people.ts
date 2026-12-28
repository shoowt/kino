import type { FriendView } from '../api.js';
import { $, call, esc, message } from './lib.js';
import { sharing, watching } from './share.js';
import { actions, attempt, forms, go, live, place, say, screens, tint, view } from './shell.js';

/* ---------- rosto de cada pessoa ---------- */

/** Cor fixa para quem não escolheu uma. */
function autoColor(name: string): number {
  let sum = 0;
  for (const char of name) sum = (sum * 31 + char.codePointAt(0)!) % 360;
  return sum;
}

const initial = (name: string): string => [...name.trim()][0]?.toUpperCase() ?? '?';

/** Foto da pessoa ou a inicial dela na cor escolhida. */
export function face(name: string, avatar: string | null | undefined, classes = ''): string {
  if (avatar?.startsWith('data:')) return `<span class="face ${classes}" style="background-image:url('${esc(avatar)}')"></span>`;
  const hue = avatar?.startsWith('cor:') ? Number(avatar.slice(4)) : autoColor(name);
  return `<span class="face ${classes}" style="--p:${hue}">${esc(initial(name))}</span>`;
}

/* ---------- rodapé ---------- */

let paintedRow = '';
/** Miniatura do que está tocando, fora da tela do player. */
export function paintRow(): void {
  const row = $('#row')!;
  const { stage } = live.world;
  if (place.screen !== 'room' && (watching() || sharing())) {
    row.hidden = false;
    const html = `<div class="mini-player">${watching() ? '<button class="thumb" id="share-mini" data-do="room" aria-label="Voltar à transmissão"></button>' : ''}<div><b>${watching() ? 'Transmissão de tela na sala' : 'Você está transmitindo sua tela'}</b></div></div>
      <div class="acts"><button class="quietline" data-do="room">${watching() ? 'Voltar à transmissão' : 'Ver a transmissão'}</button>${sharing() ? '<button class="quiet" data-do="stop-share">Parar transmissão</button>' : ''}</div>`;
    if (html !== paintedRow) row.innerHTML = paintedRow = html;
    return;
  }
  row.hidden = place.screen === 'room' || place.screen === 'tv' || !stage;
  if (row.hidden || !stage) return;
  const html = `<div class="mini-player"><button class="thumb" data-video="mini" data-do="room" aria-label="Voltar ao player" ${stage.art ? `style="background-image:url('${esc(stage.art)}')"` : ''}></button>
    <div><b>${esc(stage.title)}</b><span>${esc(stage.subtitle ?? '')}</span></div></div>
    <div class="acts"><button class="quietline" data-do="room">Voltar ao player</button><button class="quiet" data-do="stop">Parar</button></div>`;
  if (html === paintedRow) return;
  paintedRow = html;
  row.innerHTML = html;
}

/* ---------- party: sala e amigos, recolhidos no topo ---------- */

const STATUS: Record<string, string> = { loading: 'Carregando', buffering: 'Carregando', failed: 'O vídeo não abriu', idle: '', ready: '' };
const MAX_FACES = 4;
const party = $('#party')!;
const partyButton = $('#party-button')!;
let paintedParty = '';
let paintedTop = '';

function person(name: string, avatar: string | null | undefined, note: string, button = ''): string {
  return `<li>${face(name, avatar)}<div><b>${esc(name)}</b>${note ? `<span>${esc(note)}</span>` : ''}</div>${button}</li>`;
}

function partyHtml(): string {
  const { room, friends } = live.world;
  const names = new Set(room?.people.map((p) => p.name));
  const mates = friends.list.filter((f) => f.status === 'friend' && !names.has(f.name));
  const online = mates.filter((f) => f.online);
  const requests = friends.list.filter((f) => f.status === 'received').length;
  const top = room
    ? `<div class="code"><div><span>Código da sala</span><b>${esc(room.code)}</b></div><button class="quietline" data-do="copy-room">Copiar</button></div>
      <ul>${room.people.map((p) => person(p.name, p.avatar, STATUS[p.status] || (p.isHost ? 'Criou a sala' : ''))).join('')}</ul>
      <div class="acts">${place.screen === 'room' ? '' : '<button class="main" data-do="room">Voltar à sala</button>'}${room.canShare && !room.share ? '<button class="quietline" data-do="share">Compartilhar tela</button>' : ''}<button class="quietline" data-do="leave">${room.role === 'host' ? 'Fechar a sala' : 'Sair da sala'}</button></div>`
    : `<h2>Assistir junto</h2><div class="acts"><button class="main" data-do="open-room">Abrir sala</button><button class="quietline" data-do="ask-join">Entrar com código</button></div>`;
  const call = (f: FriendView): string => `<button class="quietline" data-do="call" data-arg="${f.key}" ${f.calling ? 'disabled' : ''}>${f.calling ? 'Chamando' : 'Chamar'}</button>`;
  const away = mates.length - online.length;
  const none = mates.length === 0 ? (names.size > 1 ? '' : 'Adicione amigos para chamar com um clique.') : away > 0 ? `${away} ${away === 1 ? 'amigo' : 'amigos'} offline` : '';
  return `${top}${online.length > 0 || none ? '<h2>Amigos</h2>' : ''}${online.length > 0 ? `<ul>${online.map((f) => person(f.name, f.avatar, 'Online', call(f))).join('')}</ul>` : ''}
    ${none ? `<p class="muted">${none}</p>` : ''}
    <button class="quiet all" data-do="friends">${requests > 0 ? `Ver ${requests === 1 ? 'o pedido' : `os ${requests} pedidos`} de amizade` : 'Adicionar ou ver amigos'}</button>`;
}

export function openParty(open: boolean): void {
  party.hidden = !open;
  partyButton.setAttribute('aria-expanded', String(open));
  // Na sala, o vídeo abre espaço: a janela dele ficaria por cima do painel.
  document.body.classList.toggle('party-open', open);
  if (open) paintParty();
}

/** Botão no topo, sempre à vista, e o painel, só quando aberto. */
export function paintParty(): void {
  const { room, friends } = live.world;
  const online = friends.list.filter((f) => f.status === 'friend' && f.online).length;
  const more = (room?.people.length ?? 0) - MAX_FACES;
  const inside = room
    ? `<span class="faces">${room.people.slice(0, MAX_FACES).map((p) => face(p.name, p.avatar)).join('')}</span>${more > 0 ? `<span>+${more}</span>` : ''}`
    : `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.6"/><path d="M2.5 19.5c.4-3.9 3-6 6.5-6s6.1 2.1 6.5 6M15.5 4.7a3.6 3.6 0 0 1 0 6.6M17.8 14c2.2.8 3.5 2.7 3.7 5.5"/></svg>${online > 0 ? `<span>${online}</span>` : ''}`;
  const me = face(friends.name ?? live.world.suggestedName, friends.avatar);
  if (inside + me !== paintedTop) {
    paintedTop = inside + me;
    $('#party-inside')!.innerHTML = inside;
    $('#me')!.innerHTML = me;
    partyButton.title = room ? `Sala com ${room.people.length} ${room.people.length === 1 ? 'pessoa' : 'pessoas'}` : online > 0 ? `${online} online` : 'Amigos e sala';
  }
  if (party.hidden) return;
  const html = partyHtml();
  if (html !== paintedParty) party.innerHTML = paintedParty = html;
}

actions.party = () => openParty(party.hidden);
document.addEventListener('click', (event) => {
  const target = event.target as Element;
  if (!party.hidden && target.isConnected && !target.closest('#party, #party-button')) openParty(false);
});
document.addEventListener(
  'keydown',
  (event) => {
    if (event.key !== 'Escape' || party.hidden || document.querySelector('dialog[open]')) return;
    event.stopPropagation();
    openParty(false);
    partyButton.focus();
  },
  true,
);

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
  dialog.querySelector<HTMLInputElement>('input:not([type=file])')?.select();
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
  if (await attempt(() => call('openRoom', live.world.friends.name!))) {
    go('room');
    openParty(true);
  }
  (button as HTMLButtonElement).disabled = false;
};
forms.room = (form) =>
  submit(form, async () => {
    await call('openRoom', givenName(form));
    go('room');
    openParty(true);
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
  return `<li>${face(friend.name, friend.avatar, friend.online || friend.status === 'received' ? '' : 'away')}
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

actions.friends = () => {
  openParty(false);
  go('friends');
};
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
forms.nickname = (form) => attempt(() => call('setName', String(new FormData(form).get('name')).trim()));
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

/* ---------- perfil ---------- */

const COLORS = [25, 60, 95, 150, 200, 250, 300, 345];
const PHOTO_SIZE = 128;
/** Folga abaixo do limite do motor, que confere de novo. */
const MAX_PHOTO = 11_500;
let picked: string | null = null;

/** Corta a imagem no centro e a reduz até caber: ela viaja direto entre os computadores. */
async function shrink(file: File): Promise<string> {
  const image = await createImageBitmap(file).catch(() => null);
  if (!image) throw new Error('Essa imagem não abriu. Use uma foto JPG, PNG ou WebP.');
  const side = Math.min(image.width, image.height);
  const canvas = new OffscreenCanvas(PHOTO_SIZE, PHOTO_SIZE);
  const context = canvas.getContext('2d')!;
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, PHOTO_SIZE, PHOTO_SIZE);
  for (const quality of [0.85, 0.7, 0.5, 0.3, 0.1]) {
    const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/webp', quality })).arrayBuffer());
    const photo = `data:image/webp;base64,${btoa(String.fromCharCode(...bytes))}`;
    if (photo.length <= MAX_PHOTO) return photo;
  }
  throw new Error('Essa imagem é complexa demais. Tente outra.');
}

function paintProfile(): void {
  const name = $<HTMLInputElement>('#profile-name')!.value;
  $('#profile-face')!.innerHTML = face(name, picked);
  $('#drop-photo')!.hidden = !picked?.startsWith('data:');
  for (const swatch of dialog.querySelectorAll<HTMLElement>('.swatch')) swatch.setAttribute('aria-pressed', String(swatch.dataset.arg === picked));
}

actions.profile = () => {
  const { friends, suggestedName } = live.world;
  picked = friends.avatar;
  ask(
    'profile',
    'Seu perfil',
    `<div class="portrait"><div id="profile-face"></div><div><label class="quietline file">Escolher foto<input type="file" id="photo" class="sr" accept="image/png,image/jpeg,image/webp,image/gif,image/avif"></label><button type="button" class="quiet" id="drop-photo" data-do="drop-photo">Remover foto</button></div></div>
    <div class="swatches" role="group" aria-label="Cor">${COLORS.map((hue) => `<button type="button" class="swatch" data-do="pick-color" data-arg="cor:${hue}" style="--p:${hue}" aria-label="Cor ${COLORS.indexOf(hue) + 1}"></button>`).join('')}</div>
    <label>Nome<input id="profile-name" name="name" maxlength="24" autocomplete="off" required value="${esc(friends.name ?? suggestedName)}"></label>
    <p>Seus amigos e quem estiver na sala com você veem seu nome e sua foto.</p>`,
    'Salvar',
  );
  paintProfile();
};
actions['pick-color'] = (color) => {
  picked = color;
  paintProfile();
};
actions['drop-photo'] = () => {
  picked = null;
  paintProfile();
};
dialog.addEventListener('input', (event) => {
  if ((event.target as Element).id === 'profile-name') paintProfile();
});
dialog.addEventListener('change', (event) => {
  const input = event.target as HTMLInputElement;
  const file = input.id === 'photo' ? input.files?.[0] : undefined;
  if (!file) return;
  const wrong = $('.wrong', dialog)!;
  void shrink(file).then(
    (photo) => {
      if (!input.isConnected) return;
      wrong.hidden = true;
      picked = photo;
      paintProfile();
    },
    (err: unknown) => {
      wrong.textContent = message(err);
      wrong.hidden = false;
    },
  );
  input.value = '';
});
forms.profile = (form) =>
  submit(form, async () => {
    const name = String(new FormData(form).get('name')).trim();
    if (!name) throw new Error('Escreva um nome.');
    await call('setProfile', name, picked);
    say('Perfil salvo');
  });
