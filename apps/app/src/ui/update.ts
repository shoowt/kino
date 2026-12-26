import { $, call, esc } from './lib.js';
import { actions, attempt, live, place, say } from './shell.js';

const SEEN_KEY = 'versao-avisada';
const dialog = $<HTMLDialogElement>('#dialog')!;
const button = $('#update')!;
let painted = '';
let asked = false;

function html(): string {
  const { update, device } = live.world;
  if (!update) return '';
  const { version, notes, state, progress, message } = update;
  const news = notes.length > 0 ? `<ul class="news">${notes.map((note) => `<li>${esc(note)}</li>`).join('')}</ul>` : '<p>Melhorias e correções.</p>';
  const percent = Math.round((progress ?? 0) * 100);
  const foot = {
    new: '<div class="acts"><button class="main" data-do="install-update">Atualizar agora</button><button class="quietline" data-do="close-dialog">Depois</button></div>',
    working: `<p role="status">${progress === null ? 'Baixando e preparando. Leva um ou dois minutos, e dá para continuar usando o KINO.' : `Baixando: ${percent}%`}</p><progress max="1" ${progress === null ? '' : `value="${progress}"`}></progress>`,
    ready: `<p>${device === 'android' ? 'Tudo baixado. O Android pede a sua confirmação para instalar.' : 'Tudo pronto. A versão nova começa quando o KINO abrir de novo.'}</p>
      <div class="acts"><button class="main" data-do="finish-update">${device === 'android' ? 'Instalar' : 'Reabrir o KINO'}</button><button class="quietline" data-do="close-dialog">Depois</button></div>`,
    failed: `<p class="wrong" role="alert">${esc(message ?? 'A atualização não terminou.')}</p><div class="acts"><button class="main" data-do="install-update">Tentar de novo</button><button class="quietline" data-do="close-dialog">Depois</button></div>`,
  }[state];
  return `<div class="update" id="update-box"><h2 id="dialog-title">Novidades do KINO ${esc(version)}</h2>${news}${foot}</div>`;
}

function paint(): void {
  const next = html();
  if (next === painted && $('#update-box')) return;
  dialog.innerHTML = painted = next;
}

actions.update = () => {
  paint();
  dialog.showModal();
};
actions['install-update'] = () => {
  asked = true;
  return attempt(() => call('installUpdate'));
};
actions['finish-update'] = () => attempt(() => call('restart'));

/** Mostra o botão no topo e, uma vez por versão, abre as novidades sozinho se a pessoa não estiver no meio de algo. */
export function paintUpdate(): void {
  const { update, device, stage, room } = live.world;
  button.hidden = !update;
  if (!update) return;
  const text = update.state === 'working' ? 'Atualizando' : update.state === 'ready' && device === 'computer' ? 'Reabrir' : 'Atualizar';
  if (button.textContent !== text) button.textContent = text;
  if ($('#update-box')) paint();
  if (asked && update.state === 'ready') {
    asked = false;
    if (device === 'android') void attempt(() => call('restart'));
    else if (!dialog.open) say('Atualização pronta. Reabra o KINO para usar.');
  }
  if (update.state !== 'new' || stage || room || place.screen !== 'home' || dialog.open || $<HTMLInputElement>('#q')!.value || localStorage.getItem(SEEN_KEY) === update.version) return;
  localStorage.setItem(SEEN_KEY, update.version);
  actions.update!('', button);
}
