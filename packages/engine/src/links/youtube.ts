const HOSTS = /^(?:(?:www|m|music)\.)?youtube(?:-nocookie)?\.com$/i;
const VIDEO_ID = /^[\w-]{11}$/;

export function isYoutubeId(id: string): boolean {
  return VIDEO_ID.test(id);
}

/** Id do vídeo em um link do YouTube; `null` para outros sites, playlists e canais. */
export function youtubeId(url: URL): string | null {
  const [first, second] = url.pathname.split('/').filter(Boolean);
  let id: string | null | undefined;
  if (/^(?:www\.)?youtu\.be$/i.test(url.hostname)) id = first;
  else if (HOSTS.test(url.hostname)) {
    if (first === 'watch') id = url.searchParams.get('v');
    else if (['shorts', 'live', 'embed', 'v'].includes(first ?? '')) id = second;
  }
  return id && isYoutubeId(id) ? id : null;
}

/** Início pedido no link (`t=90`, `t=1m30s`), em segundos. */
export function youtubeStart(url: URL): number | undefined {
  const raw = url.searchParams.get('t') ?? url.searchParams.get('start') ?? '';
  const match = /^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s?)?$/.exec(raw);
  const seconds = match ? Number(match[1] ?? 0) * 3_600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0) : 0;
  return seconds > 0 ? seconds : undefined;
}
