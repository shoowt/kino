import { input, select, Separator } from '@inquirer/prompts';
import readline from 'node:readline';
import pc from 'picocolors';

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

export function notice(line: string): void {
  pendingNotices.push(line);
}

export function clearScreen(): void {
  // Limpa a tela visível e o histórico de rolagem, e leva o cursor ao topo.
  if (process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[3J\x1b[H');
}

/** Cada menu é uma tela nova: limpa, mostra a marca, o cabeçalho e os avisos pendentes. */
function beginScreen(header: string[] = []): number {
  screensShown = true;
  clearScreen();
  const lines = [pc.bold('K I N O'), '', ...header];
  if (header.length > 0) lines.push('');
  if (pendingNotices.length > 0) lines.push(...pendingNotices.splice(0), '');
  process.stdout.write(`${lines.join('\n')}\n`);
  return lines.length;
}

/** Executa um prompt do inquirer com Esc mapeado para "voltar". */
async function withEscape<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T | Back> {
  readline.emitKeypressEvents(process.stdin);
  const controller = new AbortController();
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
  }
}

export function choose<T>(
  message: string,
  choices: ReadonlyArray<ChoiceItem<T> | Separator>,
  options: { default?: T; pageSize?: number } & ScreenOptions = {},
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
  );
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
