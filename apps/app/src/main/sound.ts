import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const SOURCE = fileURLToPath(new URL('../../sound/windows.cs', import.meta.url));
/** A captura por programa chegou no Windows 10 versão 2004. */
const FIRST_WINDOWS_BUILD = 19041;
const RATE = 48_000;
const CHANNELS = 2;
/** Cada bloco tem 10 ms. */
const BLOCK = (RATE / 100) * CHANNELS;
const POLL_MS = 1_000;

/** Um programa que abriu o som do computador. */
export interface SoundApp {
  key: string;
  name: string;
  /** Volume agora, de 0 a 1; `null` se o sistema não informa. */
  level: number | null;
  active: boolean;
  /** O sistema não consegue separar este programa de outro que está desligado. */
  blocked: boolean;
}

interface Backend {
  start(): Promise<void>;
  choose(keys: string[]): void;
  stop(): void;
}

type Report = { apps(list: SoundApp[]): void; pcm(block: Uint8Array): void; failed(reason: string): void };

/**
 * Lista os programas que estão usando o som e captura só os escolhidos.
 * Eventos: `apps` (lista), `pcm` (10 ms de som em float de 32 bits, estéreo, 48 kHz) e `failed` (motivo).
 */
export class Sound extends EventEmitter<{ apps: [SoundApp[]]; pcm: [Uint8Array]; failed: [string] }> {
  private backend: Backend | null = null;

  constructor(private readonly dataDir: string) {
    super();
  }

  async start(): Promise<void> {
    if (this.backend) return;
    const report: Report = {
      apps: (list) => this.emit('apps', list),
      pcm: (block) => this.emit('pcm', block),
      failed: (reason) => {
        this.stop();
        this.emit('failed', reason);
      },
    };
    const backend =
      process.platform === 'win32' ? new WindowsSound(this.dataDir, report) : process.platform === 'linux' ? new LinuxSound(report) : null;
    if (!backend) throw new Error('Neste sistema a transmissão vai sem som.');
    this.backend = backend;
    try {
      await backend.start();
    } catch (err) {
      if (this.backend === backend) this.stop();
      throw err;
    }
  }

  choose(keys: string[]): void {
    this.backend?.choose(keys);
  }

  stop(): void {
    this.backend?.stop();
    this.backend = null;
  }
}

/* ---------- Windows ---------- */

/** Compila o capturador com o compilador que já vem no Windows, uma vez por versão. */
async function buildCapture(dataDir: string): Promise<string> {
  if (Number(os.release().split('.')[2]) < FIRST_WINDOWS_BUILD) throw new Error('Para transmitir o som, é preciso o Windows 10 versão 2004 ou mais novo.');
  const code = await fs.promises.readFile(SOURCE);
  const program = path.join(dataDir, `kino-som-${createHash('sha256').update(code).digest('hex').slice(0, 12)}.exe`);
  if (fs.existsSync(program)) return program;
  const root = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET');
  const compiler = ['Framework64', 'FrameworkArm64', 'Framework'].map((dir) => path.join(root, dir, 'v4.0.30319', 'csc.exe')).find((file) => fs.existsSync(file));
  if (!compiler) throw new Error('Este Windows não tem o .NET Framework 4, usado para separar o som dos programas.');
  // Compila com outro nome: um programa pela metade nunca fica no lugar do certo.
  const draft = path.join(dataDir, `kino-som-${process.pid}.tmp.exe`);
  try {
    await run(compiler, ['/nologo', '/optimize', '/target:winexe', '/codepage:65001', `/out:${draft}`, SOURCE], { windowsHide: true });
    await fs.promises.rename(draft, program);
  } catch (err) {
    await fs.promises.rm(draft, { force: true });
    throw new Error('Não foi possível preparar a captura de som. O antivírus pode ter bloqueado.', { cause: err });
  }
  for (const old of await fs.promises.readdir(dataDir)) {
    if (/^kino-som-[\da-f]{12}\.exe$/.test(old) && old !== path.basename(program)) await fs.promises.rm(path.join(dataDir, old), { force: true }).catch(() => undefined);
  }
  return program;
}

class WindowsSound implements Backend {
  private child: ChildProcessWithoutNullStreams | null = null;
  private chosen: string[] = [];
  private stopped = false;

  constructor(
    private readonly dataDir: string,
    private readonly report: Report,
  ) {}

  async start(): Promise<void> {
    const program = await buildCapture(this.dataDir);
    if (this.stopped) return;
    const child = spawn(program, [String(process.pid)], { windowsHide: true });
    this.child = child;
    let buffer: Buffer = Buffer.alloc(0);
    child.stdout.on('data', (chunk: Buffer) => {
      buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
      while (buffer.length >= 5) {
        const end = 5 + buffer.readUInt32LE(1);
        if (buffer.length < end) break;
        const content = buffer.subarray(5, end);
        if (buffer[0] === 1) this.report.apps(JSON.parse(content.toString('utf8')) as SoundApp[]);
        else this.report.pcm(new Uint8Array(content));
        buffer = buffer.subarray(end);
      }
    });
    child.stderr.resume();
    child.stdin.on('error', () => undefined);
    const gone = (): void => {
      if (!this.stopped) this.report.failed('A captura de som parou. A imagem continua.');
    };
    child.once('error', gone);
    child.once('exit', gone);
    this.choose(this.chosen);
  }

  choose(keys: string[]): void {
    this.chosen = keys;
    this.child?.stdin.write(`${keys.join('\t')}\n`);
  }

  stop(): void {
    this.stopped = true;
    // O capturador encerra quando a entrada fecha.
    this.child?.stdin.end();
  }
}

/* ---------- Linux: PulseAudio ou PipeWire ---------- */

export interface Playing {
  index: string;
  pid: number;
  key: string;
  name: string;
  active: boolean;
}

/** Lê a saída de `pactl list sink-inputs`: cada item é um som tocando. */
export function parseSinkInputs(text: string): Playing[] {
  return text
    .split(/^Sink Input #/m)
    .slice(1)
    .flatMap((block) => {
      const property = (name: string): string => new RegExp(`^\\s*${name.replaceAll('.', '\\.')} = "(.*)"$`, 'm').exec(block)?.[1] ?? '';
      const index = /^\d+/.exec(block)?.[0];
      const given = property('application.name') || property('media.name');
      const key = property('application.process.binary') || given;
      // O Discord, por exemplo, se apresenta com o nome da biblioteca de som.
      const name = /webrtc|^alsa|^playback|^audio/i.test(given) ? key : given;
      if (!index || !key) return [];
      return [{ index, key, name: name || key, pid: Number(property('application.process.id')) || 0, active: !/^\s*Corked: yes$/m.test(block) }];
    });
}

/** Junta os sons no mesmo ritmo, sem deixar nenhum acumular atraso. */
export class Mixer {
  private readonly queues = new Map<string, { data: Float32Array; flowing: boolean }>();
  private static readonly PREBUFFER = BLOCK * 3;
  private static readonly LIMIT = BLOCK * 20;

  get size(): number {
    return this.queues.size;
  }

  add(id: string): void {
    this.queues.set(id, { data: new Float32Array(0), flowing: false });
  }

  remove(id: string): void {
    this.queues.delete(id);
  }

  write(id: string, samples: Float32Array): void {
    const queue = this.queues.get(id);
    if (!queue) return;
    const all = new Float32Array(queue.data.length + samples.length);
    all.set(queue.data);
    all.set(samples, queue.data.length);
    queue.data = all.length > Mixer.LIMIT ? all.slice(all.length - Mixer.PREBUFFER) : all;
  }

  read(): Float32Array {
    const mix = new Float32Array(BLOCK);
    for (const queue of this.queues.values()) {
      if (!queue.flowing && queue.data.length < Mixer.PREBUFFER) continue;
      queue.flowing = queue.data.length >= BLOCK;
      const part = queue.data.subarray(0, BLOCK);
      for (let i = 0; i < part.length; i++) mix[i]! += part[i]!;
      queue.data = queue.data.slice(part.length);
    }
    return mix;
  }
}

function isOurs(pid: number): boolean {
  let current = pid;
  for (let depth = 0; current > 1 && depth < 32; depth++) {
    if (current === process.pid) return true;
    try {
      // O nome do processo, entre parênteses, pode ter espaços.
      current = Number(fs.readFileSync(`/proc/${current}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[1]);
    } catch {
      return false;
    }
  }
  return false;
}

class LinuxSound implements Backend {
  private readonly recorders = new Map<string, ChildProcess>();
  private readonly mixer = new Mixer();
  private chosen = new Set<string>();
  private playing: Playing[] = [];
  private timers: NodeJS.Timeout[] = [];
  private reading = false;

  constructor(private readonly report: Report) {}

  async start(): Promise<void> {
    try {
      await this.refresh();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Para transmitir o som, instale o pacote pulseaudio-utils e abra esta tela de novo.', { cause: err });
      throw new Error('O KINO não conseguiu falar com o som deste Linux.', { cause: err });
    }
    const began = performance.now();
    let sent = 0;
    this.timers = [
      setInterval(() => void this.refresh().catch(() => undefined), POLL_MS),
      setInterval(() => {
        const due = Math.floor((performance.now() - began) / 10);
        if (due - sent > 50) sent = due;
        for (; sent < due; sent++) {
          if (this.mixer.size === 0) continue;
          this.report.pcm(new Uint8Array(this.mixer.read().buffer));
        }
      }, 10),
    ];
  }

  private async refresh(): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    try {
      const { stdout } = await run('pactl', ['list', 'sink-inputs'], { env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 4 * 1024 * 1024 });
      this.playing = parseSinkInputs(stdout).filter((p) => !isOurs(p.pid));
    } finally {
      this.reading = false;
    }
    const apps = new Map<string, SoundApp>();
    for (const { key, name, active } of this.playing) {
      const app = apps.get(key);
      if (app) app.active ||= active;
      else apps.set(key, { key, name, level: null, active, blocked: false });
    }
    this.report.apps([...apps.values()]);
    this.follow();
  }

  /** Um gravador por som escolhido. */
  private follow(): void {
    const wanted = new Set(this.playing.filter((p) => this.chosen.has(p.key)).map((p) => p.index));
    for (const [index, recorder] of this.recorders) {
      if (wanted.has(index)) continue;
      this.recorders.delete(index);
      this.mixer.remove(index);
      recorder.kill();
    }
    for (const index of wanted) {
      if (this.recorders.has(index)) continue;
      const recorder = spawn('parec', [`--monitor-stream=${index}`, '--format=float32le', `--rate=${RATE}`, `--channels=${CHANNELS}`, '--latency-msec=20', '--raw'], { stdio: ['ignore', 'pipe', 'ignore'] });
      this.recorders.set(index, recorder);
      this.mixer.add(index);
      let rest: Buffer = Buffer.alloc(0);
      recorder.stdout!.on('data', (chunk: Buffer) => {
        if (this.recorders.get(index) !== recorder) return;
        const bytes = Buffer.concat([rest, chunk]);
        const whole = bytes.length - (bytes.length % (4 * CHANNELS));
        rest = bytes.subarray(whole);
        this.mixer.write(index, new Float32Array(new Uint8Array(bytes.subarray(0, whole)).buffer));
      });
      const gone = (): void => {
        if (this.recorders.get(index) !== recorder) return;
        this.recorders.delete(index);
        this.mixer.remove(index);
      };
      recorder.once('error', gone);
      recorder.once('exit', gone);
    }
  }

  choose(keys: string[]): void {
    this.chosen = new Set(keys);
    this.follow();
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.choose([]);
  }
}
