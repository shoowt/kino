import type { Stage } from '../api.js';
import { $, call, clock, esc } from './lib.js';
import { placeScreen, shareLine, shareText, sharing, watching } from './share.js';
import { actions, attempt, forms, go, live, paintFrame, place, say, screens, tint, view } from './shell.js';

const PHASES: Record<Stage['phase'], string> = {
  resolving: 'Preparando',
  'connecting-peers': 'Procurando quem tem o vídeo',
  'installing-links': 'Baixando o suporte a esse site. É só na primeira vez.',
  'opening-browser': 'Abrindo o YouTube',
  starting: 'Abrindo o vídeo',
  'fetching-subtitles': 'Buscando legendas',
  started: 'Abrindo o vídeo',
  failed: 'Não foi possível abrir',
};

/** O que acontece enquanto o vídeo não aparece. */
export const phaseText = (stage: Stage): string => (stage.phase === 'started' ? '' : (stage.message ?? PHASES[stage.phase]));

/** Troca o conteúdo só quando muda, para não perder o foco nem piscar. */
function set(selector: string, html: string): void {
  const element = $(selector);
  if (!element || element.dataset.html === html) return;
  element.dataset.html = html;
  element.innerHTML = html;
}

function screenText(): string {
  const { stage, room, queue } = live.world;
  const share = shareText();
  if (share !== null) return share;
  if (stage) {
    if (stage.phase !== 'failed') return `<p>${esc(stage.message ?? PHASES[stage.phase])}</p>`;
    return `<p>${esc(stage.message ?? PHASES.failed)}</p><div class="acts">${queue.length > 0 && room?.role !== 'guest' ? '<button class="main" data-do="next">Ir para o próximo da fila</button>' : ''}<button class="quietline" data-do="home">Escolher outro vídeo</button></div>`;
  }
  if (room?.canReopen) return '<p>Você fechou o vídeo, mas a sala continua assistindo.</p><button class="main" data-do="reopen">Voltar a assistir</button>';
  const shareButton = room?.canShare ? '<button class="quietline" data-do="share">Compartilhar tela</button>' : '';
  if (room?.role === 'guest') return `<p>Esperando quem criou a sala escolher o que assistir. Você pode colar um link na fila${room.canShare ? ' ou compartilhar sua tela' : ''}.</p>${shareButton}`;
  if (queue.length > 0) return '<p>Há vídeos esperando na fila.</p><button class="main" data-do="play-queue">Tocar a fila</button>';
  return `<p>Escolha um filme no catálogo ou cole um link na fila para começar.</p><div class="acts"><button class="main" data-do="home">Ver o catálogo</button>${shareButton}</div>`;
}

/** A fila só ocupa espaço quando tem algo a mostrar; `null` deixa o KINO decidir. */
let queueWanted: boolean | null = null;
const queueOpen = (): boolean => queueWanted ?? ((!live.world.stage && !watching() && !sharing()) || live.world.queue.length > 0);

function queueButton(): string {
  const { length } = live.world.queue;
  return `<button class="quiet queue-button" data-do="toggle-queue" aria-pressed="${queueOpen()}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6.5h16M4 12h10M4 17.5h10M18 12.5v7M14.5 16h7"/></svg>Fila${length > 0 ? ` (${length})` : ''}</button>`;
}

function nowLine(): string {
  const { stage, room, hasNext } = live.world;
  if (watching() || sharing()) return `${shareLine()}${queueButton()}`;
  if (!stage) return '';
  const network = live.player?.network;
  const waiting = room?.waitingFor ?? [];
  const notes = [
    stage.subtitle ?? '',
    room && !room.connected ? 'reconectando à sala' : waiting.length > 0 ? `esperando ${waiting.join(' e ')}` : '',
    network ? `${network.peers} conexões, ${(network.speed / 1024 ** 2).toFixed(1).replace('.', ',')} MB/s` : '',
  ].filter(Boolean);
  return `<div><b>${esc(stage.title)}</b> <span>${esc(notes.join(', '))}</span></div>
    ${waiting.length > 0 ? '<button class="quietline" data-do="skip-wait">Começar sem esperar</button>' : ''}
    ${stage.inPage && hasNext ? '<button class="quietline" data-do="next">Próximo</button>' : ''}
    ${room?.canShare ? '<button class="quiet" data-do="share">Compartilhar tela</button>' : ''}<button class="quietline by-remote" data-do="full">Tela cheia</button>${queueButton()}<button class="quiet" data-do="stop">${room && room.role === 'host' && room.people.length > 1 ? 'Parar para todos' : 'Parar'}</button>`;
}

function queueList(): string {
  const { queue } = live.world;
  return (
    queue
      .map((q) => `<li><div><b>${esc(q.title)}</b><span>${esc(q.duration ? `${q.by}, ${clock(q.duration)}` : q.by)}</span></div><button class="quiet" data-do="drop" data-arg="${esc(q.id)}" aria-label="Tirar ${esc(q.title)} da fila">Tirar</button></li>`)
      .join('') || '<li style="display:block" class="muted">A fila está vazia.</li>'
  );
}

screens.room = {
  render() {
    view.innerHTML = `<div class="hall"><section class="stage"><div class="fit"><div class="screen" data-video="room"><div class="empty" id="screen-text"></div></div></div>
      <div class="now" id="now"></div></section>
      <aside class="queue"><h2 id="queue-title"></h2><form data-form="link"><label class="sr" for="link">Link do vídeo</label><input id="link" name="url" placeholder="Cole um link" autocomplete="off" spellcheck="false" required><button class="quietline">Pôr na fila</button></form>
        <ul class="items" id="queue"></ul></aside></div>`;
    this.update!();
  },
  update() {
    const { stage, room } = live.world;
    void tint(stage?.art ?? null);
    $('.screen')!.style.backgroundImage = stage?.art ? `url("${encodeURI(stage.art)}")` : '';
    $('.hall')!.classList.toggle('split', queueOpen());
    const text = screenText();
    set('#screen-text', text);
    $('#screen-text')!.hidden = text === '';
    set('#now', nowLine());
    set('#queue', queueList());
    placeScreen();
    $('#queue-title')!.textContent = stage ? 'A seguir' : 'Fila';
  },
};

let dark = false;
/** As luzes se apagam enquanto o vídeo anda. */
export function dim(): void {
  const { stage } = live.world;
  const next = place.screen === 'room' && stage !== null && stage.phase !== 'failed' && live.player?.status === 'playing';
  if (next === dark) return;
  dark = next;
  document.body.classList.toggle('dark', dark);
  paintFrame();
}

export async function addLink(url: string): Promise<boolean> {
  go('room');
  say('Procurando o vídeo');
  return attempt(async () => {
    const text = await call('addLink', url.trim());
    if (text) say(text);
    else $('#toast')!.classList.remove('on');
  });
}

actions.room = () => go('room');
actions.full = () => attempt(() => call('fullscreen', true));
actions['toggle-queue'] = () => {
  queueWanted = !queueOpen();
  screens.room.update!();
  if (queueWanted && matchMedia('(hover: hover)').matches) $('#link')?.focus();
};
actions.stop = () => attempt(() => call('stop'));
actions.next = () => attempt(() => call('next'));
actions.reopen = () => attempt(() => call('reopen'));
actions['play-queue'] = () => attempt(() => call('playQueue'));
actions['skip-wait'] = () => attempt(() => call('command', { type: 'togglePause' }));
actions.drop = (id) => attempt(() => call('removeLink', id));
actions['copy-room'] = async () => {
  await call('copy', live.world.room?.code ?? '');
  say('Código copiado');
};
actions.leave = async (_arg, button) => {
  (button as HTMLButtonElement).disabled = true;
  await attempt(() => call('leaveRoom'));
  (button as HTMLButtonElement).disabled = false;
};
forms.link = async (form) => {
  const input = form.querySelector('input')!;
  const url = input.value;
  input.value = '';
  // Um link que falhou volta para o campo, para corrigir.
  if (!(await addLink(url))) {
    const field = $<HTMLInputElement>('#link');
    if (field && !field.value) field.value = url;
  }
};
