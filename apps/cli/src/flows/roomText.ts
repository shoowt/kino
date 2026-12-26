import type { RoomActivity, RoomPerson, RoomView } from '@kino/engine';
import pc from 'picocolors';
import { fit, formatTime } from '../ui/term.js';

const STATUS: Record<RoomPerson['status'], string> = {
  idle: '',
  loading: 'carregando',
  buffering: 'carregando buffer',
  ready: 'pronto',
  failed: 'não conseguiu abrir',
};

export function activityText({ kind, name, position, title }: RoomActivity): string {
  switch (kind) {
    case 'join':
      return `${name} entrou na sala`;
    case 'leave':
      return `${name} saiu da sala`;
    case 'pause':
      return `${name} pausou`;
    case 'play':
      return `${name} deu play`;
    case 'seek':
      return `${name} foi para ${formatTime(position)}`;
    case 'next':
      return `${name} pediu o próximo`;
    case 'queue':
      return `${name} pôs na fila: ${title ?? 'um link'}`;
    case 'share':
      return `${name} está transmitindo a tela`;
  }
}

/** Resumo da sala em uma linha, para o painel do player e o topo dos menus. */
export function roomLine(view: RoomView, width: number): string {
  if (!view.connected) return pc.yellow(fit('Sala: reconectando…', width));
  if (view.waitingFor.length > 0) {
    return pc.yellow(fit(`Esperando ${view.waitingFor.join(', ')} carregar · espaço começa sem esperar`, width));
  }
  return pc.cyan(fit(`Sala ${view.code} · ${view.people.map((p) => p.name).join(', ')}`, width));
}

export function peopleLines(view: RoomView): string[] {
  return view.people.map((p) => {
    const details = [p.isHost ? 'criou a sala' : '', STATUS[p.status]].filter(Boolean).join(' · ');
    return `  ${pc.green('●')} ${p.name}${details ? pc.dim(`  ${details}`) : ''}`;
  });
}
