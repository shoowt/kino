import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { BlockList, isIP } from 'node:net';
import path from 'node:path';
import { cleanText } from '../room/protocol.js';
import { createLogger, errorMessage } from '../util/logger.js';
import type { LinkInfo } from './PlayQueue.js';
import { youtubeId } from './youtube.js';

const log = createLogger('links');

const RELEASE = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download';
/** Os sites mudam com frequência, e só versões recentes do yt-dlp acompanham. */
const UPDATE_INTERVAL_MS = 2 * 24 * 60 * 60 * 1_000;
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const CHECK_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 60_000;
const MAX_PLAYLIST = 50;
/** Arquivos que o mpv abre sozinho. */
const MEDIA_FILE = /\.(mp4|m4v|mkv|webm|mov|avi|ts|m3u8|mpd|mp3|m4a|aac|ogg|opus|flac|wav)$/i;

export class LinkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LinkError';
  }
}

const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 127],
  ['fc00::', 7],
  ['fe80::', 10],
] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv6');
}

/** Valida um link colado. Aceita endereços sem `https://`. */
export function parseLink(input: string): URL {
  const text = input.trim();
  let url: URL | null = null;
  try {
    url = new URL(/^[a-z][\w+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    /* tratado abaixo */
  }
  if (!url || !/^https?:$/.test(url.protocol) || text.length > 2_000 || !(url.hostname.includes('.') || isIP(url.hostname.replace(/[[\]]/g, '')) || url.hostname === 'localhost')) {
    throw new LinkError('Link inválido. Cole o endereço completo, começando com https://');
  }
  return url;
}

/** Endereços da rede de casa só abrem para quem está nela, e um convidado não deve apontar para a rede dos outros. */
export function isLocalLink(url: URL): boolean {
  const host = url.hostname.replace(/[[\]]/g, '');
  const version = isIP(host);
  if (version === 0) return host === 'localhost' || /\.(localhost|local|lan|home|internal)$/i.test(host);
  return PRIVATE.check(host, version === 6 ? 'ipv6' : 'ipv4');
}

export function needsExtractor(url: string): boolean {
  return !MEDIA_FILE.test(new URL(url).pathname);
}

function run(file: string, args: string[], timeout: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, maxBuffer: 64 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout, stderr: stderr || (err ? errorMessage(err) : '') }),
    );
  });
}

interface Extracted {
  _type?: string;
  title?: unknown;
  duration?: unknown;
  url?: unknown;
  webpage_url?: unknown;
  entries?: unknown;
}

function toInfo(entry: Extracted, fallbackUrl: string | null): LinkInfo[] {
  const candidate = fallbackUrl ?? entry.webpage_url ?? entry.url;
  if (typeof candidate !== 'string') return [];
  try {
    const url = parseLink(candidate);
    const duration = typeof entry.duration === 'number' && entry.duration > 0 ? Math.round(entry.duration) : null;
    return [{ url: url.href, title: cleanText(entry.title, 200) ?? url.hostname, duration }];
  } catch {
    return [];
  }
}

/**
 * Transforma um link colado em vídeos para a fila, com o yt-dlp. O programa é baixado do
 * repositório oficial na primeira vez, conferido pelo SHA-256 e atualizado de tempos em tempos.
 */
export class LinkResolver {
  /** Caminho do yt-dlp, exista ele ou não. */
  readonly program: string;
  private readonly stateFile: string;
  private pending: Promise<void> | null = null;

  constructor(
    dataDir: string,
    private readonly nodePath: string = process.execPath,
    private readonly available: boolean = true,
  ) {
    const dir = path.join(dataDir, 'bin');
    this.program = process.platform === 'win32' ? path.join(dir, 'yt-dlp', 'yt-dlp.exe') : path.join(dir, 'yt-dlp');
    this.stateFile = path.join(dir, 'yt-dlp.json');
  }

  get installed(): boolean {
    return fs.existsSync(this.program);
  }

  /** Este link vai precisar baixar o yt-dlp antes. */
  needsDownload(input: string): boolean {
    try {
      const url = parseLink(input);
      return this.available && !this.installed && !youtubeId(url) && needsExtractor(url.href);
    } catch {
      return false;
    }
  }

  /** O YouTube exige rodar JavaScript: usa o mesmo Node do KINO. */
  get runtime(): string {
    return `node:${this.nodePath}`;
  }

  /** Garante o yt-dlp instalado e recente. Sem internet para atualizar, segue com o que já existe. */
  ensure(): Promise<void> {
    this.pending ??= this.install().finally(() => {
      this.pending = null;
    });
    return this.pending;
  }

  /** Descobre título e duração. Uma playlist vira vários vídeos. */
  async resolve(url: URL): Promise<LinkInfo[]> {
    const video = youtubeId(url);
    if (video) return [{ url: url.href, title: await youtubeTitle(video), duration: null }];
    if (!needsExtractor(url.href)) {
      const file = url.pathname.split('/').pop() ?? '';
      let name = file;
      try {
        name = decodeURIComponent(file);
      } catch {
        /* mantém o nome codificado */
      }
      return [{ url: url.href, title: cleanText(name, 200) ?? url.hostname, duration: null }];
    }
    if (!this.available) throw new LinkError('Neste aparelho abrem links do YouTube e links diretos de vídeo, como .mp4 e .m3u8.');
    await this.ensure();
    const args = ['--ignore-config', '--no-warnings', '--js-runtimes', this.runtime, '--flat-playlist', '--no-playlist'];
    const { ok, stdout, stderr } = await run(this.program, [...args, '-I', `1:${MAX_PLAYLIST}`, '-J', '--', url.href], PROBE_TIMEOUT_MS);
    if (!ok) {
      log.warn(`yt-dlp recusou um link: ${stderr.trim().slice(-500)}`);
      throw new LinkError(explain(stderr));
    }
    let data: Extracted;
    try {
      data = JSON.parse(stdout) as Extracted;
    } catch {
      throw new LinkError('Não foi possível ler esse link.');
    }
    const links = Array.isArray(data.entries)
      ? (data.entries as Array<Extracted | null>).flatMap((entry) => (entry ? toInfo(entry, null) : []))
      : toInfo(data, url.href);
    if (links.length === 0) throw new LinkError('Nenhum vídeo encontrado nesse link.');
    return links;
  }

  private async install(): Promise<void> {
    const state = this.readState();
    if (this.installed && state && Date.now() - state.checkedAt < UPDATE_INTERVAL_MS) return;
    try {
      const asset = state?.asset ?? (await pickAsset());
      const expected = await expectedHash(asset);
      if (!this.installed || state?.sum !== expected) await this.download(asset, expected);
      fs.writeFileSync(this.stateFile, JSON.stringify({ asset, sum: expected, checkedAt: Date.now() }));
    } catch (err) {
      if (this.installed) {
        log.warn(`yt-dlp não atualizado: ${errorMessage(err)}`);
        return;
      }
      if (err instanceof LinkError) throw err;
      log.error(`yt-dlp não instalado: ${errorMessage(err)}`);
      throw new LinkError('Não foi possível baixar o suporte a links. Verifique a internet e tente de novo.');
    }
  }

  private async download(asset: string, expected: string): Promise<void> {
    log.info(`Baixando ${asset}.`);
    const response = await fetch(`${RELEASE}/${asset}`, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const content = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(content).digest('hex') !== expected) throw new Error('o arquivo baixado não confere com o original');
    const dir = path.dirname(this.stateFile);
    fs.mkdirSync(dir, { recursive: true });
    const temp = fs.mkdtempSync(path.join(dir, 'novo-'));
    try {
      const file = path.join(temp, asset);
      fs.writeFileSync(file, content, { mode: 0o755 });
      if (!asset.endsWith('.zip')) {
        fs.renameSync(file, this.program);
        return;
      }
      const target = path.dirname(this.program);
      const unpacked = path.join(temp, 'yt-dlp');
      fs.mkdirSync(unpacked);
      const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
      const { ok, stderr } = await run(tar, ['-xf', file, '-C', unpacked], DOWNLOAD_TIMEOUT_MS);
      if (!ok) throw new Error(`extração: ${stderr.trim()}`);
      // Falha se um vídeo estiver usando a versão atual; nesse caso ela continua valendo.
      if (fs.existsSync(target)) fs.renameSync(target, path.join(temp, 'antigo'));
      fs.renameSync(unpacked, target);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  private readState(): { asset: string; sum: string; checkedAt: number } | null {
    try {
      const state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) as { asset?: unknown; sum?: unknown; checkedAt?: unknown };
      const { asset, sum, checkedAt } = state;
      return typeof asset === 'string' && typeof sum === 'string' && typeof checkedAt === 'number' ? { asset, sum, checkedAt } : null;
    } catch {
      return null;
    }
  }
}

/** Título pelo serviço público de incorporação do YouTube, que também diz se o vídeo pode tocar fora do site. */
async function youtubeTitle(video: string): Promise<string> {
  const target = encodeURIComponent(`https://www.youtube.com/watch?v=${video}`);
  let status: number;
  try {
    const response = await fetch(`https://www.youtube.com/oembed?format=json&url=${target}`, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
    status = response.status;
    if (response.ok) return cleanText(((await response.json()) as { title?: unknown }).title, 200) ?? 'YouTube';
  } catch (err) {
    log.warn(`Título do YouTube: ${errorMessage(err)}`);
    throw new LinkError('O YouTube não respondeu. Verifique a internet e tente de novo.');
  }
  if (status === 401 || status === 403) throw new LinkError('Esse vídeo é privado ou não pode ser assistido fora do site do YouTube.');
  if (status === 400 || status === 404) throw new LinkError('Esse vídeo não está disponível.');
  // Instabilidade do serviço de títulos não impede o vídeo de tocar.
  return 'Vídeo do YouTube';
}

function explain(stderr: string): string {
  if (/not a bot/i.test(stderr)) return 'O YouTube bloqueou esta conexão, pedindo para confirmar que não é um robô. Tente mais tarde ou use outro site.';
  if (/unsupported url|no video|no media/i.test(stderr)) return 'Não achei vídeo nesse link, ou o site não é suportado.';
  if (/private|members-only|login|logged-in|sign in|cookies/i.test(stderr)) return 'Esse vídeo é privado ou exige login.';
  if (/not available|unavailable|removed|geo|404/i.test(stderr)) return 'Esse vídeo não está disponível.';
  if (/timed out|resolve|connection|network/i.test(stderr)) return 'O site não respondeu. Verifique a internet e tente de novo.';
  return 'Não foi possível abrir esse link.';
}

/** Arquivo da versão oficial para este sistema. */
async function pickAsset(): Promise<string> {
  const arm = process.arch === 'arm64';
  // O executável único se descompacta a cada uso, o que leva segundos; em pasta, abre bem mais rápido.
  if (process.platform === 'win32') return arm ? 'yt-dlp_win_arm64.zip' : 'yt-dlp_win.zip';
  // Com Python recente, a versão de 3 MB serve e abre mais rápido que a que traz o Python junto.
  const python = await run('python3', ['-c', 'import sys; sys.exit(sys.version_info < (3, 10))'], 5_000);
  if (python.ok) return 'yt-dlp';
  if (process.platform === 'darwin') return 'yt-dlp_macos';
  if (process.platform === 'linux' && (arm || process.arch === 'x64')) {
    return `yt-dlp_${fs.existsSync('/etc/alpine-release') ? 'musllinux' : 'linux'}${arm ? '_aarch64' : ''}`;
  }
  throw new LinkError('Para abrir links neste sistema, instale o Python 3.10 ou mais novo.');
}

async function expectedHash(asset: string): Promise<string> {
  const response = await fetch(`${RELEASE}/SHA2-256SUMS`, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const line = (await response.text()).split('\n').find((l) => l.trim().split(/\s+/)[1] === asset);
  const sum = line?.trim().split(/\s+/)[0]?.toLowerCase();
  if (!sum || !/^[\da-f]{64}$/.test(sum)) throw new Error(`${asset} não consta na lista oficial`);
  return sum;
}
