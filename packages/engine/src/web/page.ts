/**
 * Página aberta no navegador: o player oficial do YouTube, controlado pelo KINO.
 * Recebe comandos por EventSource e devolve o estado por POST, sempre neste computador.
 * Com `inApp`, a página está dentro do aplicativo: começa sem o clique inicial.
 */
export function playerPage(nonce: string, inApp: boolean): string {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="strict-origin-when-cross-origin">
<title>KINO</title>
<style nonce="${nonce}">
  html, body { margin: 0; height: 100%; background: #000; color: #eee; font: 16px/1.5 system-ui, sans-serif; }
  #stage { position: fixed; inset: 0; }
  #stage iframe { width: 100%; height: 100%; border: 0; display: block; }
  #message { position: fixed; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 20px; padding: 24px; text-align: center; }
  #message p { margin: 0; max-width: 36em; }
  #title { font-size: 24px; font-weight: 600; }
  button { font: inherit; font-weight: 600; padding: 12px 32px; border: 0; border-radius: 8px; background: #fff; color: #000; cursor: pointer; }
  button:focus-visible { outline: 3px solid #6cf; outline-offset: 3px; }
  [hidden] { display: none !important; }
</style>
</head>
<body${inApp ? ' data-app' : ''}>
<div id="stage" hidden><div id="player"></div></div>
<div id="message"><p id="title">KINO</p><p id="text">Conectando…</p><button id="start" hidden>Começar</button></div>
<script nonce="${nonce}">${CLIENT}</script>
</body>
</html>`;
}

const CLIENT = String.raw`
'use strict';
const PLAYING = 1, PAUSED = 2, BUFFERING = 3, ENDED = 0;
const inApp = 'app' in document.body.dataset;
const el = (id) => document.getElementById(id);
const now = () => performance.now();
let yt = null;          // player do YouTube, depois de pronto
let creating = false;
let cur = null;         // vídeo pedido: { seq, video, title, start }
let phase = 'idle';     // idle | gate | loading | active | failed
let state = -1;
let wantPaused = false;
let pauseWhenPlaying = false;
let restarted = false;  // o player já reagiu ao último pedido de vídeo
let loadedAt = 0;
let seek = null;        // { target, at }
let last = null;        // { t, at } da última leitura
let movedAt = 0;        // última vez que o vídeo avançou

/* ---------- mensagens na tela ---------- */
function show(title, text, button) {
  el('stage').hidden = true;
  el('message').hidden = false;
  el('title').textContent = title;
  el('text').textContent = text;
  el('start').hidden = !button;
  document.title = title === 'KINO' ? 'KINO' : title + ' · KINO';
  if (button) el('start').focus();
}
function showPlayer() {
  el('message').hidden = true;
  el('stage').hidden = false;
  document.title = cur.title + ' · KINO';
}

/* ---------- envio do estado, um por vez e em ordem ---------- */
let events = [], dirty = false, sending = false;
function report(event) {
  if (event) events.push(event);
  dirty = true;
  if (!sending) void flush();
}
async function flush() {
  sending = true;
  while (dirty && cur) {
    dirty = false;
    const body = JSON.stringify({ seq: cur.seq, events: events.splice(0), ...snapshot() });
    try { await fetch('state', { method: 'POST', body }); } catch { break; }
  }
  sending = false;
}
const time = () => (yt ? yt.getCurrentTime() || 0 : 0);
const stalled = () => state === PLAYING && now() - movedAt > 1500;
const buffering = () => state === BUFFERING || state === -1 || stalled() || (seek !== null && !wantPaused);
function snapshot() {
  if (phase !== 'active' || !yt) return { phase };
  const busy = buffering();
  const duration = yt.getDuration() || 0;
  return {
    phase, ended: state === ENDED, buffering: busy && state !== ENDED,
    paused: busy ? wantPaused : state !== PLAYING,
    position: seek ? seek.target : time(), duration,
    volume: yt.getVolume(), muted: yt.isMuted(), speed: yt.getPlaybackRate(),
    ahead: Math.max(0, yt.getVideoLoadedFraction() * duration - time()),
  };
}

/* ---------- abertura ---------- */
function begin() {
  const { video, start } = cur;
  phase = 'loading'; restarted = false; loadedAt = now(); seek = null; last = null; pauseWhenPlaying = false;
  showPlayer();
  if (yt) yt.loadVideoById({ videoId: video, startSeconds: start });
  else if (!creating) { creating = true; loadApi(); }
  report();
}
function loadApi() {
  const script = document.createElement('script');
  script.src = 'https://www.youtube.com/iframe_api';
  script.onerror = () => { creating = false; script.remove(); fail('offline'); };
  document.head.append(script);
}
window.onYouTubeIframeAPIReady = () => {
  const player = new YT.Player('player', {
    width: '100%', height: '100%',
    playerVars: { playsinline: 1, rel: 0, origin: location.origin },
    events: {
      onReady: () => { yt = player; if (cur && phase === 'loading') begin(); },
      onStateChange: (e) => onState(e.data),
      onError: (e) => fail(e.data),
    },
  });
};
function fail(code) {
  if (!cur || phase === 'failed') return;
  phase = 'failed';
  show('Não foi possível tocar', inApp ? 'Escolha outro vídeo para continuar.' : 'Volte ao terminal do KINO para continuar.');
  report({ type: 'error', code });
}
function onState(value) {
  state = value;
  if (value !== PLAYING && value !== PAUSED) restarted = true;
  if (value === PLAYING) movedAt = now();
  if (phase === 'active') {
    if (value === PAUSED) { wantPaused = true; pauseWhenPlaying = false; }
    if (value === PLAYING && !pauseWhenPlaying) wantPaused = false;
  }
  tick();
}

/* ---------- acompanhamento ---------- */
function tick() {
  if (!cur || !yt || (phase !== 'loading' && phase !== 'active')) return;
  const t = time(), at = now();
  const step = last ? t - last.t : 0;
  const elapsed = last ? (at - last.at) / 1000 : 0;
  if (step > 0.02) movedAt = at;
  if (phase === 'loading') {
    if (!restarted && at - loadedAt > 3000) restarted = true;
    last = { t, at };
    // Durante um anúncio o tempo do vídeo não anda: só conta como aberto quando ele começa mesmo.
    if (!restarted || state !== PLAYING || step <= 0.02 || step > 2 || t < cur.start - 2) return;
    phase = 'active';
    report({ type: 'opened' });
    if (wantPaused) yt.pauseVideo();
    return;
  }
  if (pauseWhenPlaying && state === PLAYING && step > 0.02) { pauseWhenPlaying = false; yt.pauseVideo(); }
  if (seek) {
    const arrived = Math.abs(t - seek.target) < 1.5 && state !== BUFFERING && state !== -1;
    if (arrived || at - seek.at > 10000) { seek = null; last = { t, at }; movedAt = at; report({ type: 'restart' }); return; }
  } else if (last && state !== ENDED && (step < -1 || step > elapsed * yt.getPlaybackRate() + 1)) {
    // Pulo feito nos controles do próprio player.
    seek = { target: t, at };
    report({ type: 'seek' });
  }
  last = { t, at };
  report();
}
setInterval(tick, 200);

/* ---------- comandos do KINO ---------- */
function play() {
  wantPaused = false; pauseWhenPlaying = false;
  if (phase === 'active') yt.playVideo();
}
function pause() {
  wantPaused = true;
  if (phase !== 'active') return;
  // Pausar no meio de um anúncio ou carregamento deixaria a sala esperando para sempre.
  if (state === PLAYING && !stalled()) yt.pauseVideo(); else if (state !== PAUSED && state !== ENDED) pauseWhenPlaying = true;
}
const commands = {
  load(m) {
    cur = m; wantPaused = m.paused; events = [];
    if (!inApp && navigator.userActivation && !navigator.userActivation.hasBeenActive) {
      phase = 'gate';
      show(m.title, 'Clique para começar. Depois, dá para controlar pelo terminal ou por aqui.', true);
      report();
    } else begin();
  },
  play, pause,
  toggle() { if (wantPaused) play(); else pause(); report(); },
  seek(m) {
    if (phase !== 'active') return;
    const duration = yt.getDuration() || Infinity;
    const base = seek ? seek.target : time();
    const goal = m.mode === 'relative' ? base + m.position : m.mode === 'percent' ? (duration * m.position) / 100 : m.position;
    const target = Math.max(0, Math.min(goal, duration - 0.3));
    seek = { target, at: now() };
    yt.seekTo(target, true);
    report();
  },
  volume(m) {
    if (!yt) return;
    yt.setVolume(Math.max(0, Math.min(100, m.delta === undefined ? m.value : yt.getVolume() + m.delta)));
    setTimeout(report, 60);
  },
  mute(m) { if (!yt) return; if (m.value) yt.mute(); else yt.unMute(); setTimeout(report, 60); },
  speed(m) { if (yt) yt.setPlaybackRate(m.value); },
  stop() {
    cur = null; phase = 'idle';
    if (yt) yt.stopVideo();
    show('KINO', inApp ? '' : 'Deixe esta aba aberta: o próximo vídeo do YouTube toca aqui.');
  },
  bye() { leave('O KINO foi fechado. Pode fechar esta aba.'); window.close(); },
  replaced() { leave('O KINO está aberto em outra aba.'); },
};
function leave(text) {
  source.close(); cur = null; phase = 'idle';
  if (yt) yt.stopVideo();
  show('KINO', text);
}
el('start').addEventListener('click', () => { if (cur && phase === 'gate') begin(); });

const source = new EventSource('events');
let lostTimer = null;
source.onopen = () => {
  clearTimeout(lostTimer); lostTimer = null;
  if (!cur) show('KINO', 'Pronto. O vídeo aparece aqui.');
};
source.onerror = () => { lostTimer ??= setTimeout(() => leave('O KINO foi fechado. Pode fechar esta aba.'), 5000); };
source.onmessage = (e) => { const m = JSON.parse(e.data); commands[m.type]?.(m); };
`;
