import type { EngineConfig } from '@kino/engine';
import type { Box, Pushes, ShareSource } from '../api.js';

/**
 * O que o KINO pede ao sistema em que roda. No computador, quem atende é o Electron (`desktop.ts`);
 * no Android, o aplicativo nativo.
 */
export interface Host {
  readonly device: 'computer' | 'android';
  /** Nome sugerido no lugar do usuário do sistema. */
  readonly userName: string | null;
  /** Ajustes do motor próprios deste sistema. */
  readonly engine: Partial<EngineConfig>;
  /** Transmitir a tela daqui; `null` onde ainda não dá. */
  readonly sharing: Sharing | null;
  /** Como instalar uma versão nova. */
  readonly updating: Updating;

  /** Envia para todas as telas do KINO. */
  push<K extends keyof Pushes>(name: K, data: Pushes[K]): void;
  /** Só para a tela principal. */
  pushToMain<K extends keyof Pushes>(name: K, data: Pushes[K]): void;

  isFocused(): boolean;
  focus(): void;
  /** Avisa de algo que espera resposta, com o KINO em segundo plano. */
  attention(text: string): void;
  setContent(content: 'none' | 'mpv' | 'page'): void;
  setFullscreen(on: boolean): void;
  place(box: Box | null): void;
  setFrame(color: string, ink: string): void;
  copy(text: string): void;
  fetchImage(url: string, signal: AbortSignal): Promise<{ ok: boolean; bytes: Uint8Array }>;
}

export interface Sharing {
  sources(kind: ShareSource['kind']): Promise<ShareSource[]>;
  /** Define o que a próxima captura da interface vai receber. */
  pick(id: string): void;
  listenSounds(on: boolean): void;
  chooseSounds(keys: string[]): void;
}

export interface Updating {
  /** Baixa e prepara a versão nova; `progress` vai de 0 a 1. */
  install(release: { version: string; apk: { url: string; size: number; sha256: string } | null }, progress: (value: number) => void): Promise<void>;
  /** Abre a versão instalada. */
  restart(): void;
}
