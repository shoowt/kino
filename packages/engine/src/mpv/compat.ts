import fs from 'node:fs';
import path from 'node:path';

/** Sinais de falha do próprio mpv, em geral dentro do driver de vídeo. Fechar a janela não gera nenhum deles. */
const CRASH_SIGNALS: ReadonlySet<NodeJS.Signals> = new Set(['SIGSEGV', 'SIGABRT', 'SIGBUS', 'SIGILL', 'SIGFPE', 'SIGTRAP']);

/** No Windows, uma falha encerra o processo com um código NTSTATUS de erro (0xC0000000 em diante). */
const WINDOWS_CRASH_CODE = 0xc0000000;

export function isCrash(code: number | null, signal: NodeJS.Signals | null): boolean {
  if (signal !== null) return CRASH_SIGNALS.has(signal);
  return process.platform === 'win32' && code !== null && code >>> 0 >= WINDOWS_CRASH_CODE;
}

/** Vídeo decodificado e desenhado sem depender da placa de vídeo. */
export function compatArgs(): string[] {
  switch (process.platform) {
    case 'win32':
      return ['--hwdec=no', '--vo=direct3d,gpu'];
    case 'linux':
      return ['--hwdec=no', '--vo=x11,wlshm,gpu'];
    default:
      return ['--hwdec=no'];
  }
}

/** A placa de vídeo virtual do VirtualBox costuma derrubar o mpv no Linux. */
function isVirtualBox(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    return /virtualbox/i.test(fs.readFileSync('/sys/class/dmi/id/product_name', 'utf8'));
  } catch {
    return false;
  }
}

/** Decide se o mpv abre em modo compatível e lembra da escolha entre execuções. */
export class CompatMode {
  private active: boolean;

  /** `forced` vem do usuário e vale mais que a detecção; `null` decide sozinho. */
  constructor(
    private readonly file: string,
    private readonly forced: boolean | null,
  ) {
    this.active = forced ?? (fs.existsSync(file) || isVirtualBox());
  }

  get enabled(): boolean {
    return this.active;
  }

  /** Liga após uma falha do mpv. Retorna `false` se já estava ligado ou se o usuário o desligou. */
  enable(): boolean {
    if (this.active || this.forced === false) return false;
    this.active = true;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, `${JSON.stringify({ since: new Date().toISOString() })}\n`);
    } catch {
      /* sem gravar, o modo vale só para esta execução */
    }
    return true;
  }
}
