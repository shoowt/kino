import readline from 'node:readline';

const { stdin, stdout } = process;
let held = false;

/** Ctrl+C entre duas telas (ex.: carregando uma lista): ninguém mais trata a tecla nessa hora. */
function onData(chunk: Buffer | string): void {
  if (stdin.listenerCount('keypress') > 0 || !chunk.toString().includes('\x03')) return;
  releaseKeyboard();
  stdout.write('\x1b[?25h');
  process.exit(130);
}

/**
 * Liga os eventos de tecla e mantém o teclado ligado até `releaseKeyboard`.
 *
 * Cada tela (e o inquirer) desliga a leitura ao terminar, e a seguinte religa logo depois. No Windows,
 * essa troca rápida às vezes deixa o console no modo de linha: nenhuma tecla chega até apertar Enter.
 * Por isso, enquanto o app usa o teclado, os pedidos para desligar são ignorados.
 */
export function listenKeys(): void {
  // Por padrão o Node segura o Esc por 500 ms, à espera do resto de uma sequência (setas, por exemplo).
  // No terminal ela chega inteira, então 50 ms bastam.
  readline.emitKeypressEvents(stdin, { escapeCodeTimeout: 50 } as unknown as readline.Interface);
  if (held || !stdin.isTTY) return;
  held = true;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setRawMode = () => stdin;
  stdin.pause = () => stdin;
  stdin.on('data', onData);
}

/** Devolve o teclado ao terminal, ao encerrar. */
export function releaseKeyboard(): void {
  if (!held) return;
  held = false;
  stdin.off('data', onData);
  // Remove as substituições: voltam a valer os métodos originais do stream.
  Reflect.deleteProperty(stdin, 'setRawMode');
  Reflect.deleteProperty(stdin, 'pause');
  stdin.pause();
  stdin.setRawMode(false);
}
