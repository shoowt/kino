import type { MediaTrack, PlaybackStatus, PlayerCommand, PlayerState, PlayRequest, TorrentStats } from '@kino/shared';
import pc from 'picocolors';
import type { Ctx } from '../context.js';
import { listenKeys } from '../ui/keyboard.js';
import { clearScreen, notice, QuitSignal } from '../ui/prompt.js';
import { createLinkInput, queueSummary } from './links.js';
import { activityText, roomLine } from './roomText.js';
import { columns, fit, formatBytes, formatTime, oneLine } from '../ui/term.js';

export type PlayerOutcome = 'stopped' | 'closed' | 'failed' | 'next-episode' | 'room-changed';

const PHASE_LABEL: Record<PlaybackStatus['phase'], string> = {
  resolving: 'Preparando…',
  'connecting-peers': 'Conectando aos peers do torrent…',
  'fetching-subtitles': 'Buscando legendas…',
  'installing-links': 'Baixando o suporte a links (só na primeira vez)…',
  'opening-browser': 'Abrindo no navegador. Na primeira vez, clique em Começar na aba',
  starting: 'Abrindo no mpv…',
  started: 'Reproduzindo',
  failed: 'Falhou',
};

const STATUS_LABEL: Record<PlayerState['status'], string> = {
  idle: 'Parado',
  loading: 'Carregando',
  buffering: 'Carregando buffer',
  playing: 'Reproduzindo',
  paused: 'Pausado',
  ended: 'Fim',
  error: 'Erro',
};

const LANGS: Record<string, string> = {
  por: 'Português',
  pob: 'Português (BR)',
  pt: 'Português',
  'pt-br': 'Português (BR)',
  eng: 'Inglês',
  en: 'Inglês',
  spa: 'Espanhol',
  es: 'Espanhol',
  fre: 'Francês',
  fra: 'Francês',
  ger: 'Alemão',
  deu: 'Alemão',
  ita: 'Italiano',
  jpn: 'Japonês',
  ja: 'Japonês',
  kor: 'Coreano',
};

function trackLabel(track: MediaTrack | undefined): string {
  if (!track) return 'desligada';
  const lang = track.lang ? (LANGS[track.lang.toLowerCase()] ?? track.lang.toUpperCase()) : null;
  const parts = [...new Set([lang, track.title].filter(Boolean))];
  const base = parts.length > 0 ? parts.join(' · ') : `faixa ${track.id}`;
  return track.channels ? `${base} ${track.channels}ch` : base;
}

function progressBar(position: number, duration: number | null, width: number): string {
  if (!duration || duration <= 0) return pc.dim('─'.repeat(width));
  const filled = Math.round(Math.min(1, Math.max(0, position / duration)) * width);
  return pc.white('━'.repeat(filled)) + pc.dim('─'.repeat(width - filled));
}

const HELP = 'espaço pausar · ←/→ 10s · j/l 1min · ↑/↓ volume · m mudo · a áudio · s legenda · f tela cheia · n próximo · u link · q sair';

const GUEST_HELP = `q sair da sala · ${HELP.replace(' · q sair', '')}`;
const HOST_HELP = `q parar para todos · ${HELP.replace(' · q sair', '')}`;

/**
 * Painel de reprodução no terminal. Inicia o stream, desenha a telemetria do player
 * e traduz teclas em comandos. Termina com `q`/Esc, ao fechar a janela do vídeo ou em caso de falha.
 * Para convidados de uma sala, quem abre o stream é a própria sala: o painel só acompanha.
 */
export function runPlayer(ctx: Ctx, request: PlayRequest): Promise<PlayerOutcome> {
  const { engine } = ctx;
  const room = engine.room;
  const isGuest = room?.role === 'guest';
  const stdin = process.stdin;
  const out = process.stdout;

  let phase: PlaybackStatus | null = null;
  let state: PlayerState = engine.player.getState();
  let torrent: TorrentStats | null = null;
  let flash: { text: string; until: number } | null = null;
  let failure: string | null = null;
  /** Linhas que já estão na tela, para reescrever só as que mudaram. */
  let shown: string[] = [];
  let finished = false;
  /** Último conteúdo tocado, para o resumo final (a mídia some do estado ao parar). */
  let lastMedia: { title: string; subtitle: string | null; position: number; duration: number | null } | null = null;

  return new Promise<PlayerOutcome>((resolve, reject) => {
    const notify = (text: string, duration = 2500) => {
      flash = { text, until: Date.now() + duration };
      render();
    };

    const links = createLinkInput(ctx, (text, final) => notify(text, final ? 5_000 : 120_000));

    const send = (command: PlayerCommand) => {
      engine.player.execute(command).catch((err: unknown) => notify(pc.red((err as Error).message)));
    };

    const cycleTrack = (tracks: MediaTrack[], selected: number | null, allowOff: boolean, kind: 'audio' | 'sub') => {
      if (tracks.length === 0 && state.media?.sourceKind === 'youtube') {
        notify('No YouTube, use os botões do próprio player');
        return;
      }
      if (tracks.length === 0) {
        notify(kind === 'audio' ? 'Sem faixas de áudio' : 'Sem legendas disponíveis');
        return;
      }
      const ids: Array<number | null> = [...tracks.map((t) => t.id), ...(allowOff ? [null] : [])];
      const next = ids[(ids.indexOf(selected) + 1) % ids.length] ?? null;
      if (kind === 'audio' && next !== null) send({ type: 'selectAudio', trackId: next });
      if (kind === 'sub') send({ type: 'selectSubtitle', trackId: next });
      const label = trackLabel(tracks.find((t) => t.id === next));
      notify(`${kind === 'audio' ? 'Áudio' : 'Legenda'}: ${label}`);
    };

    const canSkipFailure = (): boolean => !isGuest && engine.queue.length > 0;

    const playNext = () => {
      engine.playback.playNext().catch((err: unknown) => notify(pc.red((err as Error).message)));
    };

    const lines = (): string[] => {
      const width = columns() - 1;
      const media = state.media;
      const title = media?.title ?? 'Preparando…';
      const subtitle = media?.subtitle ? ` — ${media.subtitle}` : '';
      const source = oneLine(media?.sourceName ?? request.stream.name ?? '');
      const preparing = phase !== null && phase.phase !== 'started' && phase.phase !== 'failed';

      const statusText = failure
        ? pc.red(`✖ ${failure}`)
        : preparing && phase
          ? pc.cyan(PHASE_LABEL[phase.phase])
          : state.status === 'playing'
            ? pc.green(STATUS_LABEL[state.status])
            : pc.yellow(STATUS_LABEL[state.status]);

      const icon = state.status === 'playing' ? '▶' : state.status === 'paused' ? '❚❚' : '•';
      const live = media?.live === true;
      const timeText = `${formatTime(state.position)} / ${formatTime(state.duration)}`;
      const barWidth = Math.max(10, width - timeText.length - 4);

      const audio = state.audioTracks.find((t) => t.id === state.selectedAudioId);
      const sub = state.subtitleTracks.find((t) => t.id === state.selectedSubtitleId);
      const volume = state.muted ? 'mudo' : `${Math.round(state.volume)}%`;
      const inBrowser = media?.sourceKind === 'youtube';
      const info = preparing && phase?.phase === 'opening-browser' ? '' : inBrowser ? `Volume ${volume} · na aba do navegador` : `Volume ${volume} · Áudio ${trackLabel(audio)} · Legenda ${trackLabel(sub)}`;

      const network: string[] = [];
      if (preparing && phase?.phase === 'opening-browser' && phase.message) network.push(`se a aba não abrir: ${phase.message}`);
      if (state.buffering.cacheAheadSeconds !== null) network.push(`buffer ${Math.round(state.buffering.cacheAheadSeconds)}s`);
      if (state.buffering.active && state.buffering.percent !== null) network.push(`carregando ${state.buffering.percent}%`);
      if (torrent && media?.sourceKind === 'torrent') {
        network.push(`${torrent.peers} peers`, `${formatBytes(torrent.downloadSpeed)}/s`, `${Math.round(torrent.progress * 100)}% baixado`);
      }

      const result = [
        `${pc.bold(`${icon} ${fit(title, width - 4)}`)}${pc.dim(fit(subtitle, Math.max(0, width - title.length - 4)))}`,
        pc.dim(fit(source, width)),
        '',
        live ? `${pc.red('●')} ${pc.bold('AO VIVO')}` : `${progressBar(state.position, state.duration, barWidth)}  ${timeText}`,
        `${statusText}${info ? pc.dim(` · ${fit(info, Math.max(0, width - 22))}`) : ''}`,
        pc.dim(fit(network.join(' · '), width)),
        room && engine.room === room ? roomLine(room.view, width) : '',
        links.line ?? (flash && flash.until > Date.now() ? fit(flash.text, width) : ''),
        queueSummary(ctx, width),
        pc.dim(fit(failure ? (canSkipFailure() ? 'n próximo da fila · qualquer outra tecla volta' : 'pressione qualquer tecla para voltar') : isGuest ? GUEST_HELP : room && room.view.people.length > 1 ? HOST_HELP : HELP, width)),
      ];
      if (media?.hasNextVideo && engine.queue.length === 0 && state.status === 'ended' && !failure && !links.line) {
        result[7] = pc.cyan('Fim do episódio · n próximo episódio · q sair');
      }
      return result;
    };

    const render = () => {
      if (finished) return;
      const content = lines();
      const changes = content.map((line, i) => (line === shown[i] ? '' : `\x1b[${i + 1};1H${line}\x1b[K`)).join('');
      if (!changes) return;
      out.write(`\x1b[?2026h${changes}\x1b[${content.length + 1};1H\x1b[?2026l`);
      shown = content;
    };

    /** Ao mudar o tamanho da janela, o terminal reorganiza as linhas: redesenha do zero. */
    const onResize = () => {
      clearScreen();
      shown = [];
      render();
    };

    const finish = (outcome: PlayerOutcome | Error) => {
      if (finished) return;
      finished = true;
      // O resumo aparece no topo da próxima tela (que é limpa ao abrir).
      if (failure) notice(`${pc.red('✖')} ${failure}`);
      else if (lastMedia) {
        const where = lastMedia.position > 0 ? pc.dim(` · parou em ${formatTime(lastMedia.position)} / ${formatTime(lastMedia.duration)}`) : '';
        notice(`${pc.dim('■')} ${lastMedia.title}${lastMedia.subtitle ? pc.dim(` — ${lastMedia.subtitle}`) : ''}${where}`);
      }
      clearInterval(timer);
      links.dispose();
      for (const off of unsubscribers) off();
      stdin.off('keypress', onKey);
      out.off('resize', onResize);
      out.write('\x1b[?25h');
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };

    const outcomeAfterStop = (): PlayerOutcome =>
      engine.playback.current && engine.playback.current.videoId !== request.videoId ? 'next-episode' : 'stopped';

    const stop = async (): Promise<PlayerOutcome> => {
      const outcome = outcomeAfterStop();
      await engine.playback.stop().catch(() => undefined);
      return outcome;
    };

    const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean; shift?: boolean } | undefined) => {
      if (key?.ctrl && key.name === 'c') {
        void stop().then(() => finish(new QuitSignal()));
        return;
      }
      if (failure) {
        if (key?.name === 'n' && canSkipFailure()) playNext();
        else finish('failed');
        return;
      }
      if (links.handle(str, key)) {
        render();
        return;
      }
      switch (key?.name ?? str) {
        case 'space':
          send({ type: 'togglePause' });
          return;
        case 'left':
          send({ type: 'seek', position: key?.shift ? -60 : -10, mode: 'relative' });
          return;
        case 'right':
          send({ type: 'seek', position: key?.shift ? 60 : 10, mode: 'relative' });
          return;
        case 'j':
          send({ type: 'seek', position: -60, mode: 'relative' });
          return;
        case 'l':
          send({ type: 'seek', position: 60, mode: 'relative' });
          return;
        case 'up':
          send({ type: 'changeVolume', delta: 5 });
          return;
        case 'down':
          send({ type: 'changeVolume', delta: -5 });
          return;
        case 'm':
          send({ type: 'setMuted', muted: !state.muted });
          return;
        case 'a':
          cycleTrack(state.audioTracks, state.selectedAudioId, false, 'audio');
          return;
        case 's':
          cycleTrack(state.subtitleTracks, state.selectedSubtitleId, true, 'sub');
          return;
        case 'f':
          send({ type: 'setFullscreen', fullscreen: !state.fullscreen });
          return;
        case 'n':
          if (room?.role === 'guest') {
            room.next();
            notify('Próximo pedido à sala…');
            return;
          }
          if (!engine.playback.hasNext()) {
            notify('Não há próximo episódio nem link na fila');
            return;
          }
          notify('Próximo…');
          playNext();
          return;
        case 'q':
        case 'escape':
          void stop().then(finish);
          return;
      }
    };

    const unsubscribers = [
      engine.player.on('state', (next) => {
        state = next;
        if (next.media) {
          lastMedia = { title: next.media.title, subtitle: next.media.subtitle, position: next.media.live ? 0 : next.position, duration: next.duration };
        }
        render();
      }),
      engine.playback.on('status', (status) => {
        phase = status;
        if (status.phase === 'failed') failure = status.message ?? 'Não foi possível reproduzir.';
        else if (status.phase !== 'started') failure = null;
        render();
      }),
      engine.torrents.on('stats', (stats) => {
        torrent = stats;
      }),
      ...(room
        ? [
            room.on('activity', (activity) => notify(activityText(activity), activity.kind === 'queue' ? 5_000 : undefined)),
            room.on('change', () => render()),
            room.on('linkFailed', (reason) => notify(pc.red(reason), 5_000)),
          ]
        : []),
      ...(room && isGuest
        ? [
            room.on('media', (media) => {
              if (!media) finish('room-changed');
              else {
                failure = null;
                torrent = null;
              }
            }),
            room.on('closed', () => finish('room-changed')),
          ]
        : []),
      engine.player.on('exited', () => finish(outcomeAfterStop() === 'next-episode' ? 'next-episode' : 'closed')),
    ];

    listenKeys();
    stdin.on('keypress', onKey);
    out.on('resize', onResize);
    clearScreen();
    out.write('\x1b[?25l');

    const timer = setInterval(render, 250);
    render();

    if (isGuest) return;
    engine.playback.play(request).catch((err: unknown) => {
      failure = (err as Error).message;
      render();
    });
  });
}
