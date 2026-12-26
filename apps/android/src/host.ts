import type { MpvProcess } from '@kino/engine';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { rootCertificates } from 'node:tls';
import type { Box, PlayerView, Pushes, World } from '../../app/src/api.js';
import type { Host, Updating } from '../../app/src/main/host.js';

/** Pedidos ao aplicativo nativo. */
export type Command =
  | { do: 'place'; box: Box | null }
  | { do: 'content'; value: 'none' | 'mpv' | 'page' }
  | { do: 'fullscreen'; on: boolean }
  | { do: 'page'; url: string }
  | { do: 'copy'; text: string }
  | { do: 'attention'; text: string }
  | { do: 'focus' }
  | { do: 'frame'; color: string; ink: string }
  | { do: 'mpv'; id: number; args: string[] }
  | { do: 'kill'; id: number }
  | { do: 'install'; file: string }
  | ({ do: 'status' } & Status);

/** O que o aviso do sistema mostra enquanto o KINO toca ou está em uma sala. */
interface Status {
  title: string;
  text: string;
  /** Há vídeo aberto ou sala: o KINO continua com a tela apagada. */
  active: boolean;
  playing: boolean;
  /** Imagem se mexendo: a tela não apaga. */
  awake: boolean;
  hasVideo: boolean;
  /** O som sai do mpv. O player do YouTube cuida do som dele, e pedir junto pausaria os dois. */
  ownSound: boolean;
}

const DOWNLOAD_TIMEOUT_MS = 15 * 60_000;

/** Onde o Android guarda os certificados que os sites usam para provar quem são; o primeiro é o mais novo. */
const CERTIFICATE_DIRS = ['/apex/com.android.conscrypt/cacerts', '/system/etc/security/cacerts'];
const CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;

function systemCertificates(): readonly string[] {
  for (const dir of CERTIFICATE_DIRS) {
    try {
      const found = fs.readdirSync(dir).flatMap((name) => CERTIFICATE.exec(fs.readFileSync(path.join(dir, name), 'latin1'))?.[0] ?? []);
      if (found.length > 0) return found;
    } catch {
      // A pasta muda conforme a versão do Android.
    }
  }
  return rootCertificates;
}

/** O mpv lê os certificados de um arquivo só. */
function writeCertificates(files: string): string {
  const file = path.join(files, 'certificados.pem');
  fs.writeFileSync(file, `${systemCertificates().join('\n')}\n`);
  return file;
}

/** Opções do mpv que mudam dentro do aplicativo; valem por cima das do computador. */
function mpvOptions(files: string): string[] {
  return [
    '--vo=gpu',
    '--gpu-context=android',
    '--opengl-es=yes',
    '--hwdec=mediacodec,mediacodec-copy',
    '--ao=audiotrack,opensles',
    '--osc=no',
    `--tls-ca-file=${writeCertificates(files)}`,
    '--ytdl=no',
    '--input-default-bindings=no',
    '--config=yes',
    `--config-dir=${path.join(files, 'mpv')}`,
    // Celulares têm menos memória que computadores.
    '--demuxer-max-bytes=96MiB',
    '--demuxer-max-back-bytes=32MiB',
  ];
}

/** O mpv roda dentro do aplicativo, e o controlador do motor o trata como um processo. */
class InnerMpv extends EventEmitter implements MpvProcess {
  exitCode: number | null = null;
  readonly stderr = null;

  constructor(private readonly stop: () => void) {
    super();
  }

  kill(): boolean {
    this.stop();
    return true;
  }

  finish(code: number): void {
    this.exitCode = code;
    this.emit('exit', code, null);
  }
}

export class AndroidHost implements Host {
  readonly device = 'android';
  readonly userName = 'Convidado';
  readonly engine: Host['engine'];
  readonly sharing = null;
  readonly updating: Updating;

  private focused = true;
  private nextMpv = 1;
  private readonly players = new Map<number, InnerMpv>();
  private world: World | null = null;
  private player: PlayerView | null = null;
  private status = '';

  constructor(
    private readonly send: (command: Command) => void,
    private readonly show: (view: 'main' | 'all', name: string, data: unknown) => void,
    files: string,
    cache: string,
  ) {
    const downloads = path.join(cache, 'updates');
    // A versão baixada já foi instalada ou ficou para trás; se ainda fizer falta, é baixada de novo.
    fs.rmSync(downloads, { recursive: true, force: true });
    this.engine = {
      extractor: false,
      openPage: (url) => send({ do: 'page', url }),
      mpvLauncher: (args) => this.launchMpv([...args, ...mpvOptions(files)]),
    };
    let ready = '';
    this.updating = {
      install: async ({ version, apk }, progress) => {
        if (!apk) throw new Error('Esta versão ainda não tem instalador para Android.');
        ready = await download(apk, downloads, version, progress);
      },
      restart: () => send({ do: 'install', file: ready }),
    };
  }

  private launchMpv(args: string[]): MpvProcess {
    const id = this.nextMpv++;
    const player = new InnerMpv(() => this.send({ do: 'kill', id }));
    this.players.set(id, player);
    this.send({ do: 'mpv', id, args });
    return player;
  }

  mpvExited(id: number, code: number): void {
    this.players.get(id)?.finish(code);
    this.players.delete(id);
  }

  setFocused(on: boolean): void {
    this.focused = on;
  }

  push<K extends keyof Pushes>(name: K, data: Pushes[K]): void {
    this.show('all', name, data);
    if (name === 'world') this.world = data as World;
    else if (name === 'player') this.player = data as PlayerView;
    else return;
    this.tellStatus();
  }
  pushToMain<K extends keyof Pushes>(name: K, data: Pushes[K]): void {
    this.show('main', name, data);
  }

  private tellStatus(): void {
    const { world, player } = this;
    if (!world) return;
    const { stage, room } = world;
    const people = room ? room.people.length : 0;
    const watching = Boolean(room?.share && room.share.by !== room.selfId);
    const playing = stage !== null && player?.status === 'playing';
    const status: Status = {
      title: stage?.title ?? (watching ? (room?.share?.title ?? 'Transmissão de tela') : 'Sala aberta'),
      text: stage?.subtitle ?? (room ? `Na sala com ${people} ${people === 1 ? 'pessoa' : 'pessoas'}` : 'KINO'),
      active: (stage !== null && stage.phase !== 'failed') || room !== null,
      playing,
      awake: playing || watching || (stage !== null && ['loading', 'buffering'].includes(player?.status ?? '')),
      hasVideo: stage !== null,
      ownSound: stage !== null && !stage.inPage,
    };
    const next = JSON.stringify(status);
    if (next === this.status) return;
    this.status = next;
    this.send({ do: 'status', ...status });
  }

  isFocused(): boolean {
    return this.focused;
  }
  focus(): void {
    this.send({ do: 'focus' });
  }
  attention(text: string): void {
    this.send({ do: 'attention', text });
  }
  setContent(value: 'none' | 'mpv' | 'page'): void {
    this.send({ do: 'content', value });
  }
  setFullscreen(on: boolean): void {
    this.send({ do: 'fullscreen', on });
  }
  place(box: Box | null): void {
    this.send({ do: 'place', box });
  }
  setFrame(color: string, ink: string): void {
    this.send({ do: 'frame', color, ink });
  }
  copy(text: string): void {
    this.send({ do: 'copy', text });
  }
  async fetchImage(url: string, signal: AbortSignal): Promise<{ ok: boolean; bytes: Uint8Array }> {
    const response = await fetch(url, { signal });
    return { ok: response.ok, bytes: new Uint8Array(await response.arrayBuffer()) };
  }
}

/** Baixa o instalador e confere se é o mesmo que foi publicado. */
async function download(apk: { url: string; size: number; sha256: string }, dir: string, version: string, progress: (value: number) => void): Promise<string> {
  const file = path.join(dir, `kino-${version}.apk`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const response = await fetch(apk.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) }).catch(() => null);
  if (!response?.ok || !response.body) throw new Error('Não foi possível baixar a atualização. Verifique a internet e tente de novo.');
  const sum = createHash('sha256');
  const output = await fs.promises.open(file, 'w');
  try {
    let done = 0;
    let shown = 0;
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      done += chunk.length;
      if (done > apk.size) break;
      sum.update(chunk);
      await output.write(chunk);
      if (done - shown < apk.size / 100) continue;
      shown = done;
      progress(done / apk.size);
    }
  } catch {
    throw new Error('A internet caiu durante o download. Tente de novo.');
  } finally {
    await output.close();
  }
  if (sum.digest('hex') !== apk.sha256) {
    fs.rmSync(file, { force: true });
    throw new Error('O arquivo baixado não confere com o publicado. Tente de novo.');
  }
  return file;
}
