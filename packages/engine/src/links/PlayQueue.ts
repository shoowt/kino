import type { PlayRequest } from '@kino/shared';
import { randomUUID } from 'node:crypto';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { youtubeId, youtubeStart } from './youtube.js';

export const MAX_QUEUE = 100;
/** Tipo de conteúdo dos links: não tem ficha nem legendas nos addons. */
export const LINK_TYPE = 'link';

export interface LinkInfo {
  url: string;
  title: string;
  /** Segundos; `null` em transmissões ao vivo ou quando o site não informa. */
  duration: number | null;
}

export interface QueueItem extends LinkInfo {
  id: string;
  /** Quem adicionou. */
  by: string;
}

type PlayQueueEvents = {
  change: [];
  added: [QueueItem[]];
};

/** Links à espera da vez, na ordem em que foram adicionados. */
export class PlayQueue extends TypedEmitter<PlayQueueEvents> {
  private list: QueueItem[] = [];

  get items(): readonly QueueItem[] {
    return this.list;
  }

  /** Adiciona até o limite da fila e retorna o que coube. */
  add(links: LinkInfo[], by: string): QueueItem[] {
    const added = links.slice(0, MAX_QUEUE - this.list.length).map((link) => ({ ...link, id: randomUUID(), by }));
    if (added.length === 0) return added;
    this.list = [...this.list, ...added];
    this.emit('change');
    this.emit('added', added);
    return added;
  }

  remove(id: string): void {
    const rest = this.list.filter((item) => item.id !== id);
    if (rest.length === this.list.length) return;
    this.list = rest;
    this.emit('change');
  }

  shift(): QueueItem | null {
    const [first, ...rest] = this.list;
    if (!first) return null;
    this.list = rest;
    this.emit('change');
    return first;
  }
}

export function linkRequest(item: QueueItem): PlayRequest {
  const id = `link:${item.id}`;
  const url = new URL(item.url);
  const ytId = youtubeId(url);
  return {
    type: LINK_TYPE,
    metaId: id,
    videoId: id,
    title: item.title,
    ...(ytId
      ? { stream: { ytId, name: 'YouTube' }, startTime: youtubeStart(url) }
      : { stream: { url: item.url, name: url.hostname.replace(/^www\./, '') } }),
  };
}
