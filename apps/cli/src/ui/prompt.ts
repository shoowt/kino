import { input, select, Separator } from '@inquirer/prompts';
import pc from 'picocolors';
import { listenKeys } from './keyboard.js';
import type { LinkInput } from './linkInput.js';

export { Separator };

/** O usuário pressionou Esc: voltar à tela anterior. */
export const BACK = Symbol('back');
export type Back = typeof BACK;

/** Ctrl+C dentro de um prompt: encerrar o KINO. */
export class QuitSignal extends Error {
  constructor() {
    super('Encerrado pelo usuário.');
    this.name = 'QuitSignal';
  }
}

export interface ChoiceItem<T> {
  value: T;
  name: string;
  description?: string;
  disabled?: boolean | string;
}

export interface ScreenOptions {
  /** Linhas fixas exibidas acima do menu (ex.: detalhes do título). */
  header?: string[];
}

const theme = {
  prefix: { idle: pc.cyan('›'), done: pc.green('✔') },
  style: {
    keysHelpTip: () => pc.dim('↑↓ navegar · enter escolher · esc voltar'),
  },
};

/** Avisos a mostrar no topo da próxima tela (resultado de uma ação, erros). */
const pendingNotices: string[] = [];
let screensShown = false;

/** Indica se algum menu foi exibido (para limpar o terminal ao sair). */
export function usedScreens(): boolean {
  return screensShown;
}

/** Linhas fixas abaixo da marca em todos os menus (ex.: sala aberta). */
const statusLines = new Map<string, () => string | null>();

export function setStatusLine(name: string, provider: () => string | null): void {
  statusLines.set(name, provider);
}

export function notice(line: string): void {
  pendingNotices.push(line);
}

/** Mostra os avisos que nenhuma tela chegou a exibir (ao encerrar o app). */
export function flushNotices(): void {
  for (const line of pendingNotices.splice(0)) console.log(line);
}

export function clearScreen(): void {
  // Limpa a tela visível e o histórico de rolagem, e leva o cursor ao topo.
  if (process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
}

/**
 * Desenha uma tela inteira por cima da anterior, de uma vez só. Apagar tudo antes de escrever
 * deixaria a tela vazia por um instante, o que aparece como piscada.
 */
function paintScreen(lines: string[]): void {
  if (!process.stdout.isTTY) {
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }
  const body = lines.map((line) => `${line}\x1b[K\n`).join('');
  process.stdout.write(`\x1b[?2026h\x1b[3J\x1b[H${body}\x1b[J\x1b[?2026l`);
}

/** Cada menu é uma tela nova: limpa, mostra a marca, o cabeçalho e os avisos pendentes. */
function beginScreen(header: string[] = []): number {
  screensShown = true;
  const status = [...statusLines.values()].map((line) => line()).filter((line) => line !== null);
  const lines = [pc.bold('K I N O'), ...status, '', ...header];
  if (header.length > 0) lines.push('');
  if (pendingNotices.length > 0) lines.push(...pendingNotices.splice(0), '');
  paintScreen(lines);
  return lines.length;
}

/** Executa um prompt do inquirer com Esc mapeado para "voltar". */
async function withEscape<T>(run: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T | Back> {
  listenKeys();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal?.aborted) onAbort();
  else signal?.addEventListener('abort', onAbort);
  const onKey = (_: string, key: { name?: string } | undefined) => {
    if (key?.name === 'escape') controller.abort();
  };
  process.stdin.on('keypress', onKey);
  try {
    return await run(controller.signal);
  } catch (err) {
    const name = (err as Error | undefined)?.name;
    if (name === 'AbortPromptError') return BACK;
    if (name === 'ExitPromptError') throw new QuitSignal();
    throw err;
  } finally {
    process.stdin.off('keypress', onKey);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Com `signal`, o menu também fecha quando ele aborta, e o resultado é `BACK`. */
export function choose<T>(
  message: string,
  choices: ReadonlyArray<ChoiceItem<T> | Separator>,
  options: { default?: T; pageSize?: number; signal?: AbortSignal } & ScreenOptions = {},
): Promise<T | Back> {
  const used = beginScreen(options.header);
  const rows = process.stdout.rows ?? 24;
  // Espaço restante para a lista: pergunta, descrição do item e dica de teclas.
  const room = rows - used - 5;
  return withEscape((signal) =>
    select<T>(
      {
        message,
        choices: choices as ReadonlyArray<ChoiceItem<T> | Separator>,
        default: options.default,
        pageSize: options.pageSize ?? Math.max(5, Math.min(25, room)),
        loop: false,
        theme,
      },
      { signal, clearPromptOnDone: true },
    ),
    options.signal,
  );
}

/**
 * Tela que se redesenha sozinha até uma tecla de `keys` (ou Esc) ser pressionada ou `signal` abortar.
 * Retorna a tecla, `BACK` para Esc ou `null` se foi interrompida por `signal`.
 * As teclas de `handlers` agem sem sair da tela, e `links` recebe links colados.
 */
export function liveScreen<K extends string>(
  render: () => string[],
  keys: readonly K[],
  signal?: AbortSignal,
  handlers: Record<string, () => void> = {},
  links?: LinkInput,
): Promise<K | Back | null> {
  const { stdin, stdout } = process;
  return new Promise((resolve, reject) => {
    let previous = '';
    const notices = pendingNotices.splice(0);
    if (notices.length > 0) notices.push('');
    const draw = () => {
      const content = [pc.bold('K I N O'), '', ...notices, ...render(), ...(links?.line ? ['', links.line] : [])];
      const key = content.join('\n');
      if (key === previous) return;
      previous = key;
      paintScreen(content);
    };
    const finish = (result: K | Back | null | Error) => {
      clearInterval(timer);
      stdin.off('keypress', onKey);
      signal?.removeEventListener('abort', onAbort);
      stdout.write('\x1b[?25h');
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    const onAbort = () => finish(null);
    const onKey = (str: string | undefined, key: { name?: string; ctrl?: boolean } | undefined) => {
      if (key?.ctrl && key.name === 'c') finish(new QuitSignal());
      else if (links?.handle(str, key)) draw();
      else if (key?.name === 'escape') finish(BACK);
      else {
        const match = keys.find((k) => k === (key?.name ?? str));
        const handler = handlers[key?.name ?? ''];
        if (match) finish(match);
        else if (handler) {
          handler();
          draw();
        }
      }
    };

    screensShown = true;
    listenKeys();
    stdin.on('keypress', onKey);
    stdout.write('\x1b[?25l');
    const timer = setInterval(draw, 200);
    draw();
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort);
  });
}

export function ask(
  message: string,
  options: { default?: string; required?: boolean } & ScreenOptions = {},
): Promise<string | Back> {
  beginScreen(options.header);
  return withEscape((signal) =>
    input(
      {
        message,
        default: options.default,
        required: options.required ?? true,
        theme: { prefix: theme.prefix },
      },
      { signal, clearPromptOnDone: true },
    ),
  );
}
