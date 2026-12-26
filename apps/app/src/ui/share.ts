import type { ShareSource, SoundApp, Sounds } from '../api.js';
import { $, call, esc, message } from './lib.js';
import { actions, attempt, forms, go, live, place, say } from './shell.js';

/*
 * Transmissão da tela. A imagem e o som vão direto de um computador para cada pessoa da sala
 * (WebRTC); a sala só leva as mensagens que combinam essa conexão.
 */

const ICE: RTCConfiguration = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }] };
const FRAME_RATE = 30;
/** Dividido entre quem assiste: cada pessoa recebe a sua cópia. */
const TOTAL_BITRATE = 14_000_000;
const MAX_BITRATE = 7_000_000;
const MIN_BITRATE = 1_500_000;
/** A primeira tentativa desiste cedo; as outras dão tempo a redes lentas. */
const CONNECT_TIMEOUTS_MS = [6_000, 12_000, 15_000];
const ANNOUNCE_TIMEOUT_MS = 8_000;
const MAX_TRIES = CONNECT_TIMEOUTS_MS.length;

type Signal =
  | { kind: 'join'; session: string }
  | { kind: 'offer' | 'answer'; session: string; sdp: string }
  | { kind: 'ice'; session: string; candidate: RTCIceCandidateInit };

const send = (to: string, signal: Signal): void => void call('signal', to, JSON.stringify(signal)).catch(() => undefined);

/** Sem isto, o navegador manda o som em mono e com qualidade de ligação. */
const stereo = (sdp: string): string => sdp.replace(/(a=fmtp:\d+ [^\r\n]*useinbandfec=1)/g, '$1;stereo=1;sprop-stereo=1;maxaveragebitrate=192000');

/* ---------- quais sons vão junto ---------- */

const SOUNDS_KEY = 'sons-da-transmissao';
/** Programas de conversa começam desligados: quem assiste ouviria a própria voz de volta. */
const CHAT = /discord|vesktop|teamspeak|mumble|skype|teams|zoom|slack|telegram|whatsapp/i;

let sounds: Sounds = { apps: [], error: null, ready: false };
/** Quem apareceu depois do começo da transmissão entra desligado. */
const arrivedLate = new Set<string>();
const seen = new Set<string>();

function savedChoices(): Record<string, boolean> {
  try {
    return JSON.parse(localStorage.getItem(SOUNDS_KEY) ?? '{}') as Record<string, boolean>;
  } catch {
    return {};
  }
}

const isOn = ({ key, name }: SoundApp): boolean => savedChoices()[key] ?? !(CHAT.test(`${key} ${name}`) || arrivedLate.has(key));

function sendChoices(): void {
  void call('chooseSounds', outgoing ? sounds.apps.filter(isOn).map((app) => app.key) : []).catch(() => undefined);
}

export function onSounds(next: Sounds): void {
  sounds = next;
  let news = false;
  for (const { key } of next.apps) {
    if (seen.has(key)) continue;
    seen.add(key);
    news = true;
    if (outgoing) arrivedLate.add(key);
  }
  if (news && outgoing) sendChoices();
  paintSounds();
}

function soundNote(app: SoundApp): string {
  if (app.blocked) return isOn(app) ? 'Não dá para separar de outro programa desligado' : '';
  if (!isOn(app) && CHAT.test(`${app.key} ${app.name}`) && savedChoices()[app.key] === undefined) return 'Desligado para ninguém ouvir a própria voz';
  return app.active ? '' : 'Em silêncio agora';
}

function soundsHtml(): string {
  if (sounds.error) return `<p class="muted">${esc(sounds.error)}</p>`;
  if (!sounds.ready) return '<p class="muted">Procurando os programas com som</p>';
  if (sounds.apps.length === 0) return '<p class="muted">Nenhum programa está usando o som. Quando algum começar, ele aparece aqui.</p>';
  return `<ul>${[...sounds.apps]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(
      (app) => `<li><label>${app.icon ? `<img src="${esc(app.icon)}" alt="">` : '<i></i>'}<span><b>${esc(app.name)}</b><small>${esc(soundNote(app))}</small></span>
        <span class="level" data-level="${esc(app.key)}" ${app.level === null ? 'hidden' : ''}></span><input type="checkbox" class="switch" data-sound="${esc(app.key)}" ${isOn(app) ? 'checked' : ''}></label></li>`,
    )
    .join('')}</ul>`;
}

/** A lista aparece ao escolher a tela e durante a transmissão; o volume muda sem refazê-la. */
function paintSounds(): void {
  for (const box of document.querySelectorAll<HTMLElement>('[data-sounds]')) {
    const html = soundsHtml();
    if (box.dataset.html !== html) {
      const focused = (document.activeElement as HTMLElement | null)?.dataset.sound;
      box.dataset.html = html;
      box.innerHTML = html;
      if (focused) box.querySelector<HTMLElement>(`[data-sound="${CSS.escape(focused)}"]`)?.focus();
    }
    for (const app of sounds.apps) {
      const meter = box.querySelector<HTMLElement>(`[data-level="${CSS.escape(app.key)}"]`);
      meter?.style.setProperty('--level', String(Math.min(1, Math.sqrt(app.level ?? 0))));
    }
  }
}

document.addEventListener('change', (event) => {
  const input = event.target as HTMLInputElement;
  const key = input.dataset.sound;
  if (key === undefined) return;
  localStorage.setItem(SOUNDS_KEY, JSON.stringify({ ...savedChoices(), [key]: input.checked }));
  if (outgoing) sendChoices();
  paintSounds();
});

/* ---------- escolher o que transmitir ---------- */

const dialog = $<HTMLDialogElement>('#dialog')!;
let sources: ShareSource[] = [];
let picked = '';
let kind: ShareSource['kind'] = 'screen';
const loading = new Set<ShareSource['kind']>();

function paintPicker(): void {
  const list = $('#share-sources');
  if (!list) return;
  const shown = sources.filter((s) => s.kind === kind);
  if (!shown.some((s) => s.id === picked)) picked = kind === 'screen' ? (shown[0]?.id ?? '') : '';
  list.innerHTML =
    shown
      .map(
        (s) => `<button type="button" data-do="share-pick" data-arg="${esc(s.id)}" aria-pressed="${s.id === picked}">${s.image ? `<img src="${esc(s.image)}" alt="">` : '<img class="broken" alt="">'}
          <span>${s.icon ? `<img src="${esc(s.icon)}" alt="">` : ''}${esc(s.name)}</span></button>`,
      )
      .join('') || `<p class="muted">${loading.has(kind) ? 'Procurando' : kind === 'window' ? 'Nenhuma janela aberta. Janelas minimizadas não aparecem aqui.' : 'Nenhuma tela encontrada.'}</p>`;
  for (const tab of dialog.querySelectorAll<HTMLElement>('[data-do=share-kind]')) tab.setAttribute('aria-pressed', String(tab.dataset.arg === kind));
  dialog.querySelector<HTMLButtonElement>('.main')!.disabled = !picked;
}

async function loadSources(wanted: ShareSource['kind']): Promise<void> {
  loading.add(wanted);
  paintPicker();
  const found = await call('shareSources', wanted).catch((err: unknown) => {
    say(message(err));
    return [];
  });
  loading.delete(wanted);
  sources = [...sources.filter((s) => s.kind !== wanted), ...found];
  paintPicker();
}

actions.share = () => {
  if (outgoing) return;
  picked = '';
  kind = 'screen';
  sources = [];
  seen.clear();
  arrivedLate.clear();
  dialog.classList.add('wide');
  dialog.innerHTML = `<form data-form="share"><h2 id="dialog-title">Compartilhar tela</h2>
    <div class="tabs small"><button type="button" data-do="share-kind" data-arg="screen">Tela inteira</button><button type="button" data-do="share-kind" data-arg="window">Uma janela</button><button type="button" class="reload" data-do="share-reload">Atualizar</button></div>
    <div class="share-sources" id="share-sources"></div>
    <h3>Áudio</h3><p>Ligue os programas que seus amigos vão ouvir.</p><div class="sounds" data-sounds></div>
    <p class="wrong" role="alert" hidden></p>
    <div class="acts"><button class="main" disabled>Transmitir</button><button type="button" class="quietline" data-do="close-dialog">Cancelar</button></div></form>`;
  dialog.showModal();
  sounds = { apps: [], error: null, ready: false };
  paintSounds();
  void loadSources('screen');
  void loadSources('window');
  void call('listenSounds', true).catch(() => undefined);
};
dialog.addEventListener('close', () => {
  if (!dialog.classList.contains('wide')) return;
  dialog.classList.remove('wide');
  dialog.innerHTML = '';
  if (!outgoing) void call('listenSounds', false).catch(() => undefined);
});
actions['share-kind'] = (value) => {
  kind = value as ShareSource['kind'];
  paintPicker();
};
actions['share-pick'] = (id) => {
  picked = id;
  paintPicker();
};
actions['share-reload'] = () => loadSources(kind);

/* ---------- quem transmite ---------- */

interface Outgoing {
  title: string;
  stream: MediaStream;
  context: AudioContext;
  feed: AudioWorkletNode;
  /** `waiting`: caminhos que chegaram antes da resposta. */
  viewers: Map<string, { session: string; connection: RTCPeerConnection; waiting: RTCIceCandidateInit[] }>;
  /** A sala confirmou a transmissão. */
  announced: boolean;
  startedAt: number;
}

let outgoing: Outgoing | null = null;

export function onSound(block: Uint8Array): void {
  outgoing?.feed.port.postMessage(new Float32Array(block.buffer as ArrayBuffer, block.byteOffset, block.byteLength / 4));
}

async function begin(source: ShareSource): Promise<void> {
  await call('pickSource', source.id);
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: FRAME_RATE, max: FRAME_RATE }, width: { max: 1920 }, height: { max: 1080 } }, audio: false }).catch(() => {
    throw new Error('O sistema não deixou capturar isso. Atualize a lista e tente de novo.');
  });
  const context = new AudioContext({ sampleRate: 48_000, latencyHint: 'interactive' });
  try {
    await context.audioWorklet.addModule('sound-worklet.js');
    const feed = new AudioWorkletNode(context, 'kino-feed', { numberOfInputs: 0, outputChannelCount: [2] });
    // Vários programas altos ao mesmo tempo passariam do limite e chiariam.
    const limiter = new DynamicsCompressorNode(context, { threshold: -3, knee: 0, ratio: 20, attack: 0.002, release: 0.1 });
    const output = new MediaStreamAudioDestinationNode(context, { channelCount: 2 });
    feed.connect(limiter).connect(output);
    const [video] = stream.getVideoTracks();
    video!.contentHint = 'motion';
    video!.addEventListener('ended', () => {
      if (outgoing?.stream !== stream) return;
      say('A janela transmitida foi fechada');
      void stop();
    });
    stream.addTrack(output.stream.getAudioTracks()[0]!);
    outgoing = { title: source.name, stream, context, feed, viewers: new Map(), announced: false, startedAt: performance.now() };
    await call('startShare', source.kind === 'screen' ? 'Tela inteira' : source.name);
  } catch (err) {
    outgoing = null;
    for (const track of stream.getTracks()) track.stop();
    void context.close();
    throw err;
  }
  sendChoices();
}

forms.share = async (form) => {
  const source = sources.find((s) => s.id === picked);
  if (!source) return;
  const button = form.querySelector<HTMLButtonElement>('.main')!;
  const wrong = form.querySelector<HTMLElement>('.wrong')!;
  button.disabled = true;
  wrong.hidden = true;
  try {
    await begin(source);
    dialog.close();
    go('room');
  } catch (err) {
    wrong.textContent = message(err);
    wrong.hidden = false;
    button.disabled = false;
  }
};

/** Desliga a captura deste lado. */
function release(): void {
  if (!outgoing) return;
  const { stream, context, viewers } = outgoing;
  outgoing = null;
  for (const { connection } of viewers.values()) connection.close();
  for (const track of stream.getTracks()) track.stop();
  void context.close();
  void call('listenSounds', false).catch(() => undefined);
}

async function stop(): Promise<void> {
  release();
  await attempt(() => call('stopShare'));
}
actions['stop-share'] = stop;

function shareBitrate(): void {
  if (!outgoing) return;
  const maxBitrate = Math.max(MIN_BITRATE, Math.min(MAX_BITRATE, TOTAL_BITRATE / outgoing.viewers.size));
  for (const { connection } of outgoing.viewers.values()) {
    const sender = connection.getSenders().find((s) => s.track?.kind === 'video');
    const parameters = sender?.getParameters();
    if (!sender || !parameters?.encodings[0]) continue;
    parameters.encodings[0].maxBitrate = maxBitrate;
    void sender.setParameters(parameters).catch(() => undefined);
  }
}

async function admit(to: string, session: string): Promise<void> {
  if (!outgoing) return;
  const { stream, viewers } = outgoing;
  viewers.get(to)?.connection.close();
  const connection = new RTCPeerConnection(ICE);
  viewers.set(to, { session, connection, waiting: [] });
  for (const track of stream.getTracks()) connection.addTrack(track, stream);
  const video = connection.getTransceivers().find((t) => t.sender.track?.kind === 'video')!;
  // O H.264 costuma ser feito pela placa de vídeo, e sobra processador para o jogo.
  const codecs = RTCRtpSender.getCapabilities('video')?.codecs ?? [];
  const first = (mime: string): number => (/h264/i.test(mime) ? 0 : 1);
  video.setCodecPreferences([...codecs].sort((a, b) => first(a.mimeType) - first(b.mimeType)));
  connection.onicecandidate = ({ candidate }) => candidate && send(to, { kind: 'ice', session, candidate: candidate.toJSON() });
  connection.onconnectionstatechange = () => {
    if (connection.connectionState === 'connected') shareBitrate();
    if (!['failed', 'closed'].includes(connection.connectionState) || viewers.get(to)?.connection !== connection) return;
    connection.close();
    viewers.delete(to);
    shareBitrate();
  };
  await connection.setLocalDescription({ type: 'offer', sdp: stereo((await connection.createOffer()).sdp!) });
  send(to, { kind: 'offer', session, sdp: connection.localDescription!.sdp });
}

/* ---------- quem assiste ---------- */

interface Incoming {
  by: string;
  session: string;
  connection: RTCPeerConnection;
  timer: number;
  tries: number;
  state: 'connecting' | 'playing' | 'failed';
  /** Caminhos que chegaram antes da oferta. */
  waiting: RTCIceCandidateInit[];
}

let incoming: Incoming | null = null;
const VOLUME_KEY = 'volume-da-transmissao';
export const screenVideo = document.createElement('video');
screenVideo.autoplay = true;
screenVideo.playsInline = true;
screenVideo.volume = Math.min(1, Math.max(0, Number(localStorage.getItem(VOLUME_KEY) ?? 1) || 0));
screenVideo.addEventListener('dblclick', () => void call('fullscreen', !live.world.fullscreen));

export const watching = (): boolean => incoming !== null;
export const sharing = (): boolean => outgoing !== null;

function leave(): void {
  if (!incoming) return;
  clearTimeout(incoming.timer);
  incoming.connection.close();
  incoming = null;
  screenVideo.srcObject = null;
  screenVideo.remove();
}

function watch(by: string, tries = 1): void {
  leave();
  const session = crypto.randomUUID();
  const connection = new RTCPeerConnection(ICE);
  const current: Incoming = { by, session, connection, tries, state: 'connecting', waiting: [], timer: 0 };
  incoming = current;
  const failed = (): void => {
    if (incoming !== current || current.state === 'failed') return;
    if (tries < MAX_TRIES) {
      watch(by, tries + 1);
      return;
    }
    current.state = 'failed';
    connection.close();
    repaint();
  };
  current.timer = window.setTimeout(() => current.state === 'connecting' && failed(), CONNECT_TIMEOUTS_MS[tries - 1]);
  connection.onicecandidate = ({ candidate }) => candidate && send(by, { kind: 'ice', session, candidate: candidate.toJSON() });
  connection.onconnectionstatechange = () => {
    if (incoming !== current) return;
    if (connection.connectionState === 'connected') {
      clearTimeout(current.timer);
      current.state = 'playing';
      // Uma queda mais tarde volta a ter todas as tentativas.
      tries = 0;
      repaint();
    } else if (connection.connectionState === 'failed') failed();
  };
  connection.ontrack = ({ streams, receiver }) => {
    // Segura só o necessário: é uma transmissão ao vivo.
    if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 60;
    if (incoming === current && streams[0] && screenVideo.srcObject !== streams[0]) {
      screenVideo.srcObject = streams[0];
      void screenVideo.play().catch(() => undefined);
    }
  };
  send(by, { kind: 'join', session });
}

export async function onSignal({ from, data }: { from: string; data: string }): Promise<void> {
  let signal: Signal;
  try {
    signal = JSON.parse(data) as Signal;
  } catch {
    return;
  }
  try {
    if (signal.kind === 'join') {
      await admit(from, signal.session);
      return;
    }
    if (outgoing) {
      const viewer = outgoing.viewers.get(from);
      if (viewer?.session !== signal.session) return;
      if (signal.kind === 'answer') {
        await viewer.connection.setRemoteDescription({ type: 'answer', sdp: stereo(signal.sdp) });
        for (const candidate of viewer.waiting.splice(0)) await viewer.connection.addIceCandidate(candidate);
      } else if (signal.kind === 'ice') {
        if (viewer.connection.remoteDescription) await viewer.connection.addIceCandidate(signal.candidate);
        else viewer.waiting.push(signal.candidate);
      }
      return;
    }
    if (!incoming || incoming.by !== from || incoming.session !== signal.session) return;
    const { connection, waiting, session } = incoming;
    if (signal.kind === 'offer') {
      await connection.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
      await connection.setLocalDescription({ type: 'answer', sdp: stereo((await connection.createAnswer()).sdp!) });
      send(from, { kind: 'answer', session, sdp: connection.localDescription!.sdp });
      for (const candidate of waiting.splice(0)) await connection.addIceCandidate(candidate);
    } else if (signal.kind === 'ice') {
      if (connection.remoteDescription) await connection.addIceCandidate(signal.candidate);
      else waiting.push(signal.candidate);
    }
  } catch (err) {
    // Uma mensagem de uma tentativa que acabou de ser trocada por outra.
    console.warn('Transmissão:', err);
  }
}

actions['share-retry'] = () => {
  if (incoming) watch(incoming.by);
  repaint();
};

/* ---------- na tela ---------- */

let repaint = (): void => undefined;
export function onShareChange(callback: () => void): void {
  repaint = callback;
}

/** Acompanha a sala: começa a assistir quando alguém transmite e desliga quando acaba. */
export function followShare(): void {
  const { room } = live.world;
  const share = room?.share ?? null;
  const mine = share !== null && share.by === room?.selfId;
  if (outgoing) {
    if (mine) outgoing.announced = true;
    else if (outgoing.announced || share || !room || performance.now() - outgoing.startedAt > ANNOUNCE_TIMEOUT_MS) {
      release();
      if (room) say(share ? 'Outra pessoa já está transmitindo' : 'A transmissão foi encerrada');
    }
  }
  if (share && !mine && room?.connected) {
    if (incoming?.by !== share.by) {
      watch(share.by);
      if (place.screen !== 'room' && !document.querySelector('dialog[open]')) go('room');
    }
  } else if (incoming && !share) {
    leave();
    if (live.world.fullscreen && !live.world.stage) void call('fullscreen', false);
  }
}

const sharer = (): string => {
  const { room } = live.world;
  return room?.people.find((p) => p.id === room.share?.by)?.name ?? 'Alguém';
};

/** Texto sobre a área do vídeo; vazio quando a imagem já está passando. */
export function shareText(): string | null {
  if (outgoing) {
    const viewers = (live.world.room?.people.length ?? 1) - 1;
    return `<div class="sharing"><h2>Você está transmitindo</h2><p>${esc(outgoing.title)}, para ${viewers === 0 ? 'quem entrar na sala' : viewers === 1 ? '1 pessoa' : `${viewers} pessoas`}</p>
      <h3>Áudio</h3><div class="sounds" data-sounds></div><button class="main" data-do="stop-share">Parar transmissão</button></div>`;
  }
  if (!incoming) return null;
  if (incoming.state === 'failed') return '<p>Não foi possível receber a transmissão. A rede de um dos lados pode bloquear conexões diretas.</p><button class="main" data-do="share-retry">Tentar de novo</button>';
  return incoming.state === 'playing' ? '' : `<p>Conectando à transmissão de ${esc(sharer())}</p>`;
}

export function shareLine(): string {
  const title = live.world.room?.share?.title ?? '';
  if (outgoing) return '<div><b>Transmitindo sua tela</b></div>';
  return `<div><b>${esc(sharer())} está transmitindo</b> <span>${esc(title)}</span></div>
    <label class="volume"><span class="sr">Volume da transmissão</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9.5v5h3.5l5 4v-13l-5 4zM16 9a4.2 4.2 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11"/></svg><input type="range" id="share-volume" min="0" max="1" step="0.02" value="${screenVideo.volume}"></label>
    <button class="quietline" data-do="share-full">Tela cheia</button>`;
}

document.addEventListener('input', (event) => {
  const input = event.target as HTMLInputElement;
  if (input.id !== 'share-volume') return;
  screenVideo.volume = Number(input.value);
  screenVideo.muted = false;
  localStorage.setItem(VOLUME_KEY, input.value);
});
actions['share-full'] = () => call('fullscreen', !live.world.fullscreen);

/** Atalhos enquanto assiste. Retorna se a tecla foi usada. */
export function shareKey(key: string): boolean {
  if (!incoming) return false;
  if (key === 'f') void call('fullscreen', !live.world.fullscreen);
  else if (key === 'escape' && live.world.fullscreen) void call('fullscreen', false);
  else if (key === 'm') screenVideo.muted = !screenVideo.muted;
  else return false;
  return true;
}

/** Põe a imagem na área certa: a tela da sala ou a miniatura do rodapé. */
export function placeScreen(): void {
  paintSounds();
  if (!incoming) return;
  const area = $(place.screen === 'room' ? '.screen' : '#share-mini');
  if (!area || screenVideo.parentElement === area) return;
  area.prepend(screenVideo);
  void screenVideo.play().catch(() => undefined);
}
