import pc from 'picocolors';
import { columns, fit } from './term.js';

type Key = { name?: string; ctrl?: boolean; meta?: boolean } | undefined;

/** Teclas mais próximas que isto vieram de uma colagem, não de alguém digitando. */
const PASTE_GAP_MS = 120;
/** Silêncio que marca o fim da colagem. */
const PASTE_END_MS = 300;

function isLinkStart(text: string): boolean {
  const lower = text.toLowerCase();
  return ['http://', 'https://'].some((prefix) => prefix.startsWith(lower) || lower.startsWith(prefix));
}

/**
 * Campo de link para telas controladas por teclas. `u` abre o campo; colar um link direto na
 * tela também funciona, sem que as letras dele disparem os atalhos.
 */
export class LinkInput {
  private text: string | null = null;
  private paste: { text: string; at: number; timer: NodeJS.Timeout } | null = null;

  constructor(private readonly submit: (link: string) => void) {}

  /** O que mostrar enquanto o campo está aberto. */
  get line(): string | null {
    if (this.text === null) return null;
    // Links longos: o fim é a parte que está sendo digitada.
    const room = Math.max(10, columns() - 40);
    const shown = this.text.length > room ? `…${this.text.slice(1 - room)}` : this.text;
    return `${pc.cyan('Link:')} ${shown}${pc.cyan('▏')} ${pc.dim(fit('enter adicionar · esc cancelar', 32))}`;
  }

  /** Trata a tecla. Retorna `true` se ela era para o campo e não deve virar atalho. */
  handle(str: string | undefined, key: Key): boolean {
    const char = str && !key?.ctrl && !key?.meta && [...str].length === 1 && str >= ' ' && str !== '\x7f' ? str : null;
    const enter = key?.name === 'return' || key?.name === 'enter';

    if (this.text !== null) {
      if (key?.name === 'escape') this.text = null;
      else if (enter) this.finish(this.text);
      else if (key?.name === 'backspace') this.text = this.text.slice(0, -1);
      else if (char) this.text += char;
      return true;
    }

    if (this.paste) {
      const { text, at } = this.paste;
      if (Date.now() - at < PASTE_GAP_MS) {
        if (enter && text.includes('://')) {
          this.endPaste();
          return true;
        }
        if (char && isLinkStart(text + char)) {
          this.startPaste(text + char);
          return true;
        }
      }
      // Um link completo seguido de outra tecla: entrega o link e deixa a tecla valer.
      this.endPaste();
    }
    if (char && isLinkStart(char)) {
      this.startPaste(char);
      return true;
    }
    if (char === 'u') {
      this.text = '';
      return true;
    }
    return false;
  }

  dispose(): void {
    if (this.paste) clearTimeout(this.paste.timer);
    this.paste = null;
  }

  private startPaste(text: string): void {
    if (this.paste) clearTimeout(this.paste.timer);
    this.paste = { text, at: Date.now(), timer: setTimeout(() => this.endPaste(), PASTE_END_MS) };
  }

  private endPaste(): void {
    const text = this.paste?.text ?? '';
    this.dispose();
    if (/^https?:\/\/\S/i.test(text)) this.finish(text);
  }

  private finish(text: string): void {
    this.text = null;
    if (text.trim()) this.submit(text.trim());
  }
}
