import type { PlayerView, TitleCard, World } from '../api.js';
import { $, call, esc, message, toaster } from './lib.js';

/** `browse` (filmes e séries) e `tv` (canais) só existem na interface de TV, em `iptv.ts`. */
export type Screen = 'home' | 'title' | 'room' | 'friends' | 'addons' | 'browse' | 'tv';

interface ScreenView {
  render(): void;
  /** Atualiza só o que depende do motor, sem perder o que está sendo digitado. */
  update?(): void;
}

export const screens = {} as Record<Screen, ScreenView>;
/** Botões (`data-do`) e formulários (`data-form`) da interface. */
export const actions: Record<string, (arg: string, element: HTMLElement) => unknown> = {};
export const forms: Record<string, (form: HTMLFormElement) => unknown> = {};

export const live: { world: World; player: PlayerView | null } = { world: await call('world'), player: null };
/** `from`: a tela para onde a página do filme volta. */
export const place: { screen: Screen; section: string; from: Screen } = { screen: 'home', section: '', from: 'home' };

export const view = $('#view')!;
export const say = toaster($('#toast')!);

/** Executa uma ação da pessoa e conta na tela se ela falhar. */
export async function attempt(action: () => unknown): Promise<boolean> {
  try {
    await action();
    return true;
  } catch (err) {
    say(message(err));
    return false;
  }
}

export function render(): void {
  document.body.classList.toggle('in-room', place.screen === 'room');
  screens[place.screen].render();
  fitSigns();
}

export function go(screen: Screen): void {
  if (screen === 'title' && place.screen !== 'title') place.from = place.screen === 'browse' || place.screen === 'tv' ? place.screen : 'home';
  place.screen = screen;
  const field = $<HTMLInputElement>('#q')!;
  if (screen !== 'home') field.value = '';
  render();
  view.scrollTop = 0;
  // Quem está digitando a busca continua no campo.
  if (screen !== 'home' || document.activeElement !== field) view.focus({ preventScroll: true });
}

/* ---------- cor do filme ---------- */

const hues = new Map<string, Promise<{ h: number; c: number } | null>>();

/** Matiz que mais aparece no cartaz, dando peso às cores vivas. */
async function readHue(url: string): Promise<{ h: number; c: number } | null> {
  const bitmap = await createImageBitmap(new Blob([(await call('image', url)) as BlobPart]), { resizeWidth: 32, resizeHeight: 48 });
  const canvas = new OffscreenCanvas(32, 48);
  const context = canvas.getContext('2d')!;
  context.drawImage(bitmap, 0, 0);
  const { data } = context.getImageData(0, 0, 32, 48);
  const bins = Array.from({ length: 24 }, () => ({ weight: 0, x: 0, y: 0 }));
  let chroma = 0;
  const linear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [linear(data[i]! / 255), linear(data[i + 1]! / 255), linear(data[i + 2]! / 255)];
    const l = Math.cbrt(0.4122 * r + 0.5363 * g + 0.0515 * b);
    const m = Math.cbrt(0.2119 * r + 0.6807 * g + 0.1074 * b);
    const s = Math.cbrt(0.0883 * r + 0.2817 * g + 0.63 * b);
    const x = 1.978 * l - 2.4286 * m + 0.4506 * s;
    const y = 0.0259 * l + 0.7828 * m - 0.8087 * s;
    const c = Math.hypot(x, y);
    chroma += c;
    if (c < 0.02) continue;
    const bin = bins[Math.floor(((Math.atan2(y, x) + Math.PI) / (2 * Math.PI)) * 24) % 24]!;
    bin.weight += c;
    bin.x += x;
    bin.y += y;
  }
  const top = bins.reduce((a, b) => (b.weight > a.weight ? b : a));
  if (top.weight === 0) return { h: 215, c: 0.01 };
  return { h: Math.round(((Math.atan2(top.y, top.x) * 180) / Math.PI + 360) % 360), c: Math.min(0.05, Math.max(0.022, (chroma / (data.length / 4)) * 0.7)) };
}

let tinted = '';
/** Pinta a interface com a cor da imagem; sem imagem, volta à cor do KINO. */
export async function tint(url: string | null): Promise<void> {
  if (tinted === (url ?? '')) return;
  tinted = url ?? '';
  let hue = null;
  if (url) {
    if (!hues.has(url)) hues.set(url, readHue(url).catch(() => null));
    hue = await hues.get(url)!;
    if (tinted !== url) return;
  }
  const { style } = document.documentElement;
  style.setProperty('--h', String(hue?.h ?? 215));
  style.setProperty('--c', String(hue?.c ?? 0.04));
  paintFrame();
}

const probe = document.createElement('i');
probe.hidden = true;
document.body.append(probe);
const pixel = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;

function hex(color: string): string {
  probe.style.color = color;
  pixel.fillStyle = getComputedStyle(probe).color;
  pixel.fillRect(0, 0, 1, 1);
  return `#${[...pixel.getImageData(0, 0, 1, 1).data.slice(0, 3)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

/** Os botões da janela, que são do sistema, acompanham a cor do topo. */
export function paintFrame(): void {
  void call('frame', hex('var(--base)'), hex('var(--ink)')).catch(() => undefined);
}

/* ---------- letreiro ---------- */

const LINE_HEIGHT = 0.92;

/** Estica ou aperta a letra até o título encher a linha; só depois diminui ou quebra. */
function fitSign(element: HTMLElement | null, max: number, min: number): void {
  if (!element) return;
  const set = (size: number, stretch: number): boolean => {
    element.style.fontSize = `${size}px`;
    element.style.fontStretch = `${stretch}%`;
    return element.scrollWidth <= element.clientWidth;
  };
  element.style.whiteSpace = 'nowrap';
  for (let size = max; size >= min; size -= 4) {
    if (!set(size, 62)) continue;
    let [low, high] = [62, 125];
    for (let i = 0; i < 7; i++) {
      const middle = (low + high) / 2;
      if (set(size, middle)) low = middle;
      else high = middle;
    }
    set(size, Math.floor(low));
    return;
  }
  // Em mais de uma linha: diminui até a maior palavra caber inteira, em no máximo três linhas.
  element.style.whiteSpace = 'normal';
  element.style.overflowWrap = 'normal';
  for (let size = min + 6; size >= 26; size -= 2) {
    if (set(size, 80) && element.offsetHeight <= size * LINE_HEIGHT * 3 + 2) return;
  }
  element.style.overflowWrap = '';
}

export function fitSigns(): void {
  // Com o celular deitado, um letreiro grande empurraria os botões para fora da tela.
  const tallest = Math.max(48, innerHeight * 0.17);
  const smallest = innerWidth < 640 ? 40 : 48;
  fitSign($('.film .sign'), Math.min(92, tallest), smallest);
  fitSign($('.bill .sign'), Math.min(84, tallest), smallest);
}

/* ---------- textos ---------- */

const GENRES: Record<string, string> = {
  Action: 'Ação', Adventure: 'Aventura', Animation: 'Animação', Biography: 'Biografia', Comedy: 'Comédia', Crime: 'Crime',
  Documentary: 'Documentário', Drama: 'Drama', Family: 'Família', Fantasy: 'Fantasia', 'Game-Show': 'Game show', History: 'História',
  Horror: 'Terror', Music: 'Música', Musical: 'Musical', Mystery: 'Mistério', News: 'Notícias', 'Reality-TV': 'Reality show',
  Romance: 'Romance', 'Sci-Fi': 'Ficção científica', Sport: 'Esporte', 'Talk-Show': 'Talk show', Thriller: 'Suspense', War: 'Guerra', Western: 'Faroeste',
};
export const genre = (name: string): string => GENRES[name] ?? name;
export const score = (rating: string): string => rating.replace('.', ',');
export const image = (url: string | null, extra = ''): string => (url ? `<img src="${esc(url)}" alt="" ${extra}>` : '<img class="broken" alt="">');

// Erros de imagem não sobem na página: só a captura os vê.
document.addEventListener('error', (event) => (event.target as Element).matches?.('img') && (event.target as Element).classList.add('broken'), true);

export function isLink(text: string): boolean {
  return /^(https?:\/\/|www\.)\S+$/i.test(text.trim());
}

export function poster(card: TitleCard): string {
  const facts = [card.year, card.rating && `nota ${score(card.rating)}`].filter(Boolean).join(', ');
  return `<button class="poster${card.logo ? ' logo' : ''}" data-do="open" data-arg="${esc(card.id)}" data-name="${esc(card.name)}">${image(card.poster, 'loading="lazy"')}<b>${esc(card.name)}</b><span>${esc(facts)}</span></button>`;
}
