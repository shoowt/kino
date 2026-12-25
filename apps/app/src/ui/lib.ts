import type { Api, Bridge, Pushes } from '../api.js';

declare global {
  interface Window {
    kino: Bridge;
  }
}

/** Chama o processo principal; falhas viram `Error` com a mensagem pronta para mostrar. */
export async function call<K extends keyof Api>(method: K, ...args: Parameters<Api[K]>): Promise<Awaited<ReturnType<Api[K]>>> {
  const result = await window.kino.call(method, args);
  if ('error' in result) throw new Error(result.error);
  return result.value as Awaited<ReturnType<Api[K]>>;
}

export function listen(handlers: { [K in keyof Pushes]?: (data: Pushes[K]) => void }): void {
  window.kino.on((name, data) => (handlers as Record<string, ((data: unknown) => void) | undefined>)[name]?.(data));
}

export function $<T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document): T | null {
  return root.querySelector<T>(selector);
}

export function esc(text: unknown): string {
  return String(text ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function clock(seconds: number | null): string {
  const total = Math.max(0, Math.floor(seconds ?? 0));
  const [h, m, s] = [Math.floor(total / 3600), Math.floor(total / 60) % 60, String(total % 60).padStart(2, '0')];
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function toaster(element: HTMLElement): (text: string) => void {
  let timer = 0;
  return (text) => {
    element.textContent = text;
    element.classList.add('on');
    clearTimeout(timer);
    timer = window.setTimeout(() => element.classList.remove('on'), Math.max(3_200, text.length * 65));
  };
}
