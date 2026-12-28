import type { Episode, Source, TitleCard, TitlePage } from '../api.js';
import { call, esc, message } from './lib.js';
import { actions, attempt, genre, go, image, live, place, render, say, score, screens, tint, view } from './shell.js';

interface Open {
  card: TitleCard;
  page: TitlePage | null;
  season: number;
  episode: Episode | null;
  sources: Source[] | null;
  errors: string[];
  source: string;
  error: string;
  /** Tocar assim que houver uma fonte. */
  autoplay: boolean;
}

let open: Open | null = null;
let sourcesRequest = 0;

const refresh = (): void => {
  if (place.screen !== 'title') return;
  const top = view.scrollTop;
  render();
  view.scrollTop = top;
};

export function openTitle(card: TitleCard, autoplay = false): void {
  const current: Open = { card, page: null, season: 0, episode: null, sources: null, errors: [], source: '', error: '', autoplay };
  open = current;
  go('title');
  void load(current);
}

async function load(current: Open): Promise<void> {
  try {
    const page = await call('title', current.card.type, current.card.id);
    if (open !== current) return;
    current.page = page;
    const season = page.seasons.find((s) => s.number > 0) ?? page.seasons[0];
    current.season = season?.number ?? 0;
    current.episode = season?.episodes[0] ?? null;
  } catch (err) {
    if (open !== current) return;
    current.error = message(err);
    refresh();
    return;
  }
  await loadSources(current);
}

async function loadSources(current: Open): Promise<void> {
  const request = ++sourcesRequest;
  Object.assign(current, { sources: null, errors: [], source: '' });
  refresh();
  const { page, episode } = current;
  if (!page) return;
  try {
    const { list, errors } = await call('sources', page.type, episode?.id ?? page.videoId);
    if (open !== current || request !== sourcesRequest) return;
    current.sources = list;
    current.errors = errors;
    // 4K pesa e costuma demorar: só começa por ele quem escolher.
    const playable = list.filter((s) => s.playable);
    current.source = (playable.find((s) => s.quality.includes('1080')) ?? playable[0])?.id ?? '';
  } catch (err) {
    if (open !== current || request !== sourcesRequest) return;
    current.sources = [];
    current.errors = [message(err)];
  }
  refresh();
  if (!current.autoplay) return;
  current.autoplay = false;
  if (current.source && place.screen === 'title') await play();
}

async function play(): Promise<void> {
  if (!open?.page || !open.source) return;
  const { page, episode, source } = open;
  const started = await attempt(() => call('play', { type: page.type, id: page.id, name: page.name }, episode?.id ?? page.videoId, source));
  if (started) go('room');
}

function runtime(text: string | null): string {
  const minutes = Number.parseInt(text ?? '', 10);
  if (!minutes) return '';
  return minutes >= 60 ? `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}` : `${minutes} min`;
}

function sourceList({ sources, errors, source, page, error }: Open): string {
  if (error) return '';
  if (!page || !sources) return '<p class="wait">Procurando nos seus addons</p>';
  const failures = errors.length > 0 ? `<p class="muted">${esc(errors.join('. '))}</p>` : '';
  if (sources.length === 0) {
    return `<div class="wait">Nenhum dos seus addons tem fonte para este vídeo.<button class="quietline" data-do="addons">Instalar um addon</button></div>${failures}`;
  }
  const several = new Set(sources.map((s) => s.addon)).size > 1;
  return `<div class="sources">${sources
    .map(
      (s) => `<button class="source" data-do="source" data-arg="${s.id}" aria-pressed="${s.id === source}" ${s.playable ? '' : 'disabled'}>
      <b>${esc(s.quality)}</b><span>${esc(s.size)}</span><span>${esc(s.speed)}</span><small>${esc(several ? `${s.addon}: ${s.details}` : s.details)}</small></button>`,
    )
    .join('')}</div>${failures}`;
}

function episodes({ page, season, episode }: Open): string {
  if (!page || page.seasons.length === 0) return '';
  const current = page.seasons.find((s) => s.number === season);
  const name = (n: number): string => (n === 0 ? 'Especiais' : `Temporada ${n}`);
  return `<section class="eps">${
    page.seasons.length > 1
      ? `<select id="season" aria-label="Temporada">${page.seasons.map((s) => `<option value="${s.number}" ${s.number === season ? 'selected' : ''}>${name(s.number)}</option>`).join('')}</select>`
      : `<h2>${name(season)}</h2>`
  }${(current?.episodes ?? [])
    .map(
      (e) => `<button class="ep" data-do="episode" data-arg="${esc(e.id)}" aria-pressed="${e.id === episode?.id}">
      ${image(e.image ?? page.background, 'loading="lazy"')}<b>${e.number ?? ''}</b><span>${esc(e.name)}${e.upcoming ? `<small>Estreia em ${esc(e.upcoming)}</small>` : ''}</span></button>`,
    )
    .join('')}</section>`;
}

screens.title = {
  render() {
    if (!open) return;
    const { card, page, episode } = open;
    const film = page ?? card;
    const art = film.background ?? card.background;
    void tint(film.poster ?? card.poster);
    const { room } = live.world;
    const guest = room?.role === 'guest';
    const seasons = page?.seasons.filter((s) => s.number > 0).length ?? 0;
    const facts = [
      film.year,
      film.rating && `Nota ${score(film.rating)}`,
      runtime(page?.runtime ?? null),
      seasons > 0 && `${seasons} ${seasons === 1 ? 'temporada' : 'temporadas'}`,
      ...film.genres.slice(0, 4).map(genre),
    ].filter(Boolean);
    const what = episode ? `Assistir ${episode.number === null ? 'a este vídeo' : `ao episódio ${episode.number}`}` : 'Assistir';
    const people = page?.cast.length
      ? `Com ${page.cast.slice(0, 5).join(', ')}.${page.director.length ? ` Direção de ${page.director.slice(0, 3).join(' e ')}.` : ''}`
      : '';
    view.innerHTML = `<article class="film">${image(art).replace('<img', '<img class="still"').replace('class="still" class="broken"', 'class="still broken"')}<button class="quiet" data-do="back" style="margin-left:-10px">${place.from === 'tv' ? 'Voltar aos canais' : 'Voltar ao catálogo'}</button>
      <h1 class="sign">${esc(film.name)}</h1><p class="facts">${facts.map((f) => `<span>${esc(f)}</span>`).join('')}</p><div class="sheet"><div>
        <p class="text">${esc(film.text)}</p><p class="people">${esc(people)}</p>${open.error ? `<p class="wait">${esc(open.error)}</p>` : ''}
        ${episodes(open)}
      </div><aside class="side"><button class="main" data-do="play" ${open.source && !guest ? '' : 'disabled'}>${what}${room && room.people.length > 1 ? ' com a sala' : ''}</button>
        ${guest ? '<p class="muted">Nesta sala, quem escolhe o filme é quem criou.</p>' : ''}<h2>Fontes</h2>${sourceList(open)}
      </aside></div></article>`;
  },
};

actions.back = () => go(place.from);
actions.play = () => play();
actions.source = (id) => {
  if (!open) return;
  const list = view.querySelector('.sources');
  const top = list?.scrollTop ?? 0;
  open.source = id;
  refresh();
  view.querySelector('.sources')?.scrollTo(0, top);
};
actions.episode = (id) => {
  const episode = open?.page?.seasons.flatMap((s) => s.episodes).find((e) => e.id === id);
  if (!open || !episode || episode === open.episode) return;
  open.episode = episode;
  if (episode.upcoming) say(`Este episódio estreia em ${episode.upcoming}`);
  void loadSources(open);
};
document.addEventListener('change', (event) => {
  const select = event.target as HTMLSelectElement;
  if (select.id !== 'season' || !open?.page) return;
  open.season = Number(select.value);
  open.episode = open.page.seasons.find((s) => s.number === open!.season)?.episodes[0] ?? null;
  void loadSources(open);
});

/** Um addon entrou ou saiu: procura as fontes de novo. */
export function reloadSources(): void {
  if (open?.page) void loadSources(open);
}
