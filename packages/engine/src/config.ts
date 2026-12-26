import os from 'node:os';
import path from 'node:path';
import type { MpvProcess } from './mpv/MpvController.js';
import { VERSION } from './version.js';

export interface EngineConfig {
  appVersion: string;
  /** Pasta de dados persistentes (addons, preferências). */
  dataDir: string;
  /** Pasta de cache dos torrents (apagada ao destruir cada torrent). */
  torrentCacheDir: string;
  /** Host/porta do servidor HTTP de streaming (consumido pelo MPV). */
  streamHost: string;
  streamPort: number;
  /** Executável do MPV definido pelo usuário; `null` = localizar automaticamente. */
  mpvPath: string | null;
  /** Argumentos extras repassados ao MPV. */
  mpvExtraArgs: string[];
  mpvFullscreen: boolean;
  /** Programa que abre o YouTube; `null` = navegador padrão, `0` = não abrir sozinho. */
  browser: string | null;
  /** Mostra a página do YouTube dentro do aplicativo, no lugar do navegador. */
  openPage: ((url: string) => void) | null;
  /** Janela em que o mpv desenha o vídeo (`--wid`); `null` = janela própria do mpv. */
  mpvWindow: (() => string) | null;
  /** Inicia o mpv de outro jeito que não um programa separado, como dentro do aplicativo de Android. */
  mpvLauncher: ((args: string[]) => MpvProcess) | null;
  /** Abre links de outros sites com o yt-dlp, que não existe para Android. */
  extractor: boolean;
  /** Onde perguntar por versões novas; `null` = GitHub do KINO. */
  updateUrl: string | null;
  /** Node usado pelo yt-dlp. */
  nodePath: string;
  /** Vídeo sem placa de vídeo: `null` decide sozinho. */
  mpvCompat: boolean | null;
  /** Timeout das requisições aos addons (ms). */
  addonTimeoutMs: number;
  /** Tempo máximo para obter metadados de um torrent (ms). */
  torrentMetadataTimeoutMs: number;
  /** Torrent sem streams ativos é destruído após este tempo (ms). */
  torrentIdleTimeoutMs: number;
  torrentMaxConnections: number;
  /** Idiomas de legenda preferidos (ISO 639-2), em ordem. */
  preferredSubtitleLangs: string[];
  /** Intervalo mínimo entre emissões de telemetria do player (ms). */
  telemetryIntervalMs: number;
  /** Nós iniciais da rede das salas (`host:porta`); `null` usa a rede pública. */
  roomBootstrap: string[] | null;
}

function defaultDataDir(): string {
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming'), 'Kino');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Kino');
  }
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'kino');
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) ? value : fallback;
}

function listFromEnv(name: string, fallback: string[], separator = ','): string[] {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  return raw
    .split(separator)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function loadConfig(overrides: Partial<EngineConfig> = {}): EngineConfig {
  const dataDir = process.env.KINO_DATA_DIR ?? defaultDataDir();
  const base: EngineConfig = {
    appVersion: VERSION,
    dataDir,
    torrentCacheDir: process.env.KINO_TORRENT_CACHE_DIR ?? path.join(os.tmpdir(), 'kino-torrents'),
    streamHost: process.env.KINO_STREAM_HOST ?? '127.0.0.1',
    streamPort: intFromEnv('KINO_STREAM_PORT', 47810),
    mpvPath: process.env.KINO_MPV_PATH || null,
    mpvExtraArgs: listFromEnv('KINO_MPV_ARGS', [], ' '),
    mpvFullscreen: process.env.KINO_MPV_FULLSCREEN === '1',
    browser: process.env.KINO_BROWSER || null,
    openPage: null,
    mpvWindow: null,
    mpvLauncher: null,
    extractor: true,
    updateUrl: process.env.KINO_UPDATE_URL || null,
    nodePath: process.env.KINO_NODE || process.execPath,
    mpvCompat: process.env.KINO_MPV_COMPAT ? process.env.KINO_MPV_COMPAT !== '0' : null,
    addonTimeoutMs: intFromEnv('KINO_ADDON_TIMEOUT_MS', 15_000),
    torrentMetadataTimeoutMs: intFromEnv('KINO_TORRENT_METADATA_TIMEOUT_MS', 60_000),
    torrentIdleTimeoutMs: intFromEnv('KINO_TORRENT_IDLE_TIMEOUT_MS', 5 * 60_000),
    torrentMaxConnections: intFromEnv('KINO_TORRENT_MAX_CONNECTIONS', 55),
    preferredSubtitleLangs: listFromEnv('KINO_SUBTITLE_LANGS', ['por', 'pob', 'pt', 'eng']),
    telemetryIntervalMs: intFromEnv('KINO_TELEMETRY_INTERVAL_MS', 250),
    roomBootstrap: process.env.KINO_ROOM_BOOTSTRAP ? listFromEnv('KINO_ROOM_BOOTSTRAP', []) : null,
  };
  return { ...base, ...overrides };
}
