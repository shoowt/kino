/*
 * Controle remoto: as setas levam o foco ao botão mais próximo naquela direção, e OK aperta.
 * Só funciona no aplicativo de Android; no computador, as setas são atalhos do vídeo.
 */

type Direction = 'left' | 'right' | 'up' | 'down';

const DIRECTIONS: Record<string, Direction> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
export const direction = (event: KeyboardEvent): Direction | undefined => DIRECTIONS[event.key];
export const supported = 'kinoBack' in window;

const root = document.documentElement;
/** O controle foi a última coisa usada, e não o dedo. Numa TV, já começa assim. */
export const isTv = supported && root.dataset.tv !== undefined;
export let active = isTv;
const setActive = (on: boolean): void => {
  active = on;
  root.classList.toggle('remote', on);
};
setActive(active);
if (supported) {
  document.addEventListener('keydown', (event) => (direction(event) || event.key === 'Enter') && setActive(true), true);
  document.addEventListener('pointerdown', (event) => event.isTrusted && event.pointerType === 'touch' && setActive(false), true);
}

const FOCUSABLE = 'button:not(:disabled), a[href], input:not(:disabled):not([type=file]), select:not(:disabled), label.file';

function visible(element: HTMLElement): boolean {
  const { width, height } = element.getBoundingClientRect();
  return width > 0 && height > 0 && getComputedStyle(element).visibility !== 'hidden';
}

export const targets = (scope: ParentNode): HTMLElement[] => [...scope.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(visible);

/** O alvo mais próximo na direção pedida; quem está alinhado ganha de quem está só perto. */
export function nearest(from: DOMRect, to: Direction, candidates: HTMLElement[]): HTMLElement | null {
  const horizontal = to === 'left' || to === 'right';
  let best: HTMLElement | null = null;
  let least = Infinity;
  for (const element of candidates) {
    const box = element.getBoundingClientRect();
    const ahead = { left: from.left - box.right, right: box.left - from.right, up: from.top - box.bottom, down: box.top - from.bottom }[to];
    const center = horizontal ? (box.left + box.right - from.left - from.right) / 2 : (box.top + box.bottom - from.top - from.bottom) / 2;
    if (to === 'left' || to === 'up' ? center >= 0 : center <= 0) continue;
    const size = horizontal ? Math.min(from.width, box.width) : Math.min(from.height, box.height);
    // Botões encostados ou um pouco sobrepostos ainda contam.
    if (ahead < -size / 2) continue;
    const aside = horizontal ? Math.max(0, box.top - from.bottom, from.top - box.bottom) : Math.max(0, box.left - from.right, from.left - box.right);
    const offset = Math.abs(horizontal ? box.top + box.bottom - from.top - from.bottom : box.left + box.right - from.left - from.right) / 2;
    // Para os lados, só na mesma linha: senão a seta pularia para outra parte da tela.
    if (horizontal && aside > 0 && aside > Math.max(0, ahead)) continue;
    const cost = Math.max(0, ahead) + aside * 3 + offset * (horizontal ? 0.6 : 0.25);
    if (cost < least) [best, least] = [element, cost];
  }
  return best;
}

export function focus(element: HTMLElement, quick = false): void {
  // Passar por um campo não abre o teclado: ele só abre ao apertar OK.
  if (isText(element)) element.inputMode = 'none';
  if (element.matches('label')) element.tabIndex = 0;
  element.focus({ preventScroll: true });
  element.scrollIntoView({ block: element.closest('.bill') ? 'end' : 'center', inline: 'nearest', behavior: quick ? 'auto' : 'smooth' });
}

export const isText = (element: Element | null): element is HTMLInputElement => element instanceof HTMLInputElement && !['checkbox', 'radio', 'range', 'file', 'button'].includes(element.type);
/** O campo está sendo preenchido, com o teclado aberto. */
export const typing = (element: Element | null): boolean => isText(element) && element.inputMode !== 'none';

if (supported) document.addEventListener('focusout', (event) => isText(event.target as Element) && active && ((event.target as HTMLInputElement).inputMode = 'none'));

/** OK num campo abre o teclado; num menu, a lista dele. Devolve `true` se já cuidou da tecla. */
export function press(element: HTMLElement, openList: (select: HTMLSelectElement) => void): boolean {
  if (element instanceof HTMLSelectElement) {
    openList(element);
    return true;
  }
  if (element.matches('label')) {
    element.click();
    return true;
  }
  // Com texto, OK envia. Vazio, abre de novo o teclado que a pessoa fechou.
  if (!isText(element) || (typing(element) && element.value !== '')) return false;
  element.blur();
  element.inputMode = element.type === 'text' && element.name === 'url' ? 'url' : 'text';
  element.focus();
  return true;
}
