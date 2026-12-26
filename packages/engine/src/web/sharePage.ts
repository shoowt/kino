/**
 * Página aberta no navegador por quem usa o terminal: mostra a tela que alguém da sala transmite.
 * Fala com o KINO por EventSource e POST, neste computador; a imagem vem direto de quem transmite.
 */
export function sharePage(nonce: string): string {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>KINO</title>
<style nonce="${nonce}">
  html, body { margin: 0; height: 100%; background: #000; color: #eee; font: 16px/1.5 system-ui, sans-serif; }
  video { position: fixed; inset: 0; width: 100%; height: 100%; object-fit: contain; background: #000; }
  #message { position: fixed; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 20px; padding: 24px; text-align: center; }
  #message p { margin: 0; max-width: 36em; }
  #title { font-size: 24px; font-weight: 600; }
  button { font: inherit; font-weight: 600; padding: 12px 32px; border: 0; border-radius: 8px; background: #ffc247; color: #000; cursor: pointer; }
  #sound { position: fixed; top: 24px; left: 50%; transform: translateX(-50%); }
  button:focus-visible { outline: 3px solid #6cf; outline-offset: 3px; }
  [hidden] { display: none !important; }
</style>
</head>
<body>
<video id="screen" autoplay playsinline controls hidden></video>
<button id="sound" hidden>Ligar o som</button>
<div id="message"><p id="title">KINO</p><p id="text">Conectando…</p><button id="retry" hidden>Tentar de novo</button></div>
<script nonce="${nonce}">${CLIENT}</script>
</body>
</html>`;
}

const CLIENT = String.raw`
'use strict';
const ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }] };
// A primeira tentativa desiste cedo; as outras dão tempo a redes lentas.
const CONNECT_TIMEOUTS_MS = [6000, 12000, 15000], MAX_TRIES = CONNECT_TIMEOUTS_MS.length;
const el = (id) => document.getElementById(id);
const screen = el('screen');
let share = null;   // { by, title, name }
let current = null; // { session, connection, waiting, timer, state }

/* ---------- na tela ---------- */
function show(title, text, retry) {
  screen.hidden = true;
  el('sound').hidden = true;
  el('message').hidden = false;
  el('title').textContent = title;
  el('text').textContent = text;
  el('retry').hidden = !retry;
  document.title = title === 'KINO' ? 'KINO' : title + ' · KINO';
}
function showScreen() {
  el('message').hidden = true;
  screen.hidden = false;
  document.title = share.name + ' está transmitindo · KINO';
}
async function play() {
  try {
    await screen.play();
  } catch (err) {
    // O navegador pode exigir um clique antes de tocar som: a imagem já começa, sem ele.
    if (err.name !== 'NotAllowedError' || screen.muted) return;
    screen.muted = true;
    el('sound').hidden = false;
    await screen.play().catch(() => {});
  }
}
el('sound').addEventListener('click', () => { screen.muted = false; void screen.play().catch(() => {}); });
screen.addEventListener('volumechange', () => { if (!screen.muted) el('sound').hidden = true; });

/* ---------- conexão com quem transmite ---------- */
// Uma por vez: fora de ordem, os caminhos chegariam antes da resposta.
let line = Promise.resolve();
const send = (signal) => { line = line.then(() => fetch('signal', { method: 'POST', body: JSON.stringify(signal) })).catch(() => {}); };
// Sem isto, alguns navegadores tocam o som em mono.
const stereo = (sdp) => sdp.replace(/a=fmtp:\d+ [^\r\n]*useinbandfec=1[^\r\n]*/g, (line) => (/[ ;]stereo=/.test(line) ? line : line + ';stereo=1;sprop-stereo=1;maxaveragebitrate=192000'));

function leave() {
  if (!current) return;
  clearTimeout(current.timer);
  current.connection.close();
  current = null;
  screen.srcObject = null;
}
function watch(tries) {
  leave();
  show(share.name + ' está transmitindo', 'Conectando à transmissão…');
  const session = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  const connection = new RTCPeerConnection(ICE);
  const mine = { session, connection, waiting: [], timer: 0, state: 'connecting' };
  current = mine;
  const failed = () => {
    if (current !== mine || mine.state === 'failed') return;
    if (tries < MAX_TRIES) { watch(tries + 1); return; }
    mine.state = 'failed';
    connection.close();
    show('Não foi possível receber a transmissão', 'A rede de um dos lados pode bloquear conexões diretas.', true);
  };
  mine.timer = setTimeout(() => { if (mine.state === 'connecting') failed(); }, CONNECT_TIMEOUTS_MS[tries - 1]);
  connection.onicecandidate = ({ candidate }) => { if (candidate) send({ kind: 'ice', session, candidate: candidate.toJSON() }); };
  connection.onconnectionstatechange = () => {
    if (current !== mine) return;
    if (connection.connectionState === 'connected') {
      clearTimeout(mine.timer);
      mine.state = 'playing';
      tries = 0; // uma queda mais tarde volta a ter todas as tentativas
      showScreen();
    } else if (connection.connectionState === 'failed') failed();
  };
  connection.ontrack = ({ streams, receiver }) => {
    if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 60;
    if (current !== mine || !streams[0] || screen.srcObject === streams[0]) return;
    screen.srcObject = streams[0];
    void play();
  };
  send({ kind: 'join', session });
}
async function onSignal(signal) {
  if (!current || current.session !== signal.session) return;
  const { connection, waiting, session } = current;
  if (signal.kind === 'offer') {
    await connection.setRemoteDescription({ type: 'offer', sdp: signal.sdp });
    await connection.setLocalDescription({ type: 'answer', sdp: stereo((await connection.createAnswer()).sdp) });
    send({ kind: 'answer', session, sdp: connection.localDescription.sdp });
    for (const candidate of waiting.splice(0)) await connection.addIceCandidate(candidate);
  } else if (signal.kind === 'ice') {
    if (connection.remoteDescription) await connection.addIceCandidate(signal.candidate);
    else waiting.push(signal.candidate);
  }
}
el('retry').addEventListener('click', () => { if (share) watch(1); });

/* ---------- mensagens do KINO ---------- */
const commands = {
  share(m) {
    const same = share && m.share && share.by === m.share.by;
    share = m.share;
    if (!share) { leave(); show('KINO', 'Ninguém está transmitindo agora. Deixe esta aba aberta: a próxima transmissão aparece aqui.'); }
    else if (!same || !current) watch(1);
    else if (current.state === 'playing') showScreen();
    else if (current.state === 'connecting') show(share.name + ' está transmitindo', 'Conectando à transmissão…');
  },
  signal(m) { void onSignal(JSON.parse(m.data)).catch((err) => console.warn('Transmissão:', err)); },
  bye() { goodbye('A sala foi fechada. Pode fechar esta aba.'); },
  replaced() { goodbye('A transmissão está aberta em outra aba.'); },
};
function goodbye(text) {
  source.close(); share = null;
  leave();
  show('KINO', text);
}
const source = new EventSource('events');
let lostTimer = null;
source.onopen = () => { clearTimeout(lostTimer); lostTimer = null; };
source.onerror = () => { lostTimer ??= setTimeout(() => goodbye('O KINO foi fechado. Pode fechar esta aba.'), 5000); };
source.onmessage = (e) => { const m = JSON.parse(e.data); commands[m.type]?.(m); };
`;
