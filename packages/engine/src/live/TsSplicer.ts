const PACKET = 188;
const SYNC = 0x47;
/** O relógio do MPEG-TS tem 33 bits, em 1/90000 s. */
const WRAP = 2 ** 33;
/** Até quanto a conexão nova pode voltar no tempo e ainda ser a mesma transmissão. */
const MAX_REWIND = 120 * 90_000;

/** O relógio de um pacote que começa um quadro; `null` nos outros. */
function clockOf(packet: Buffer): number | null {
  const control = (packet[3]! >> 4) & 3;
  if (!(packet[1]! & 0x40) || !(control & 1)) return null;
  const start = control & 2 ? 5 + packet[4]! : 4;
  if (start + 19 > PACKET || packet.readUIntBE(start, 3) !== 1) return null;
  const flags = packet[start + 7]! >> 6;
  if (flags < 2) return null;
  // Quando há os dois, o DTS é o que só cresce: o PTS segue a ordem de exibição.
  const at = start + (flags === 3 ? 14 : 9);
  return ((packet[at]! >> 1) & 7) * 2 ** 30 + (packet[at + 1]! << 22) + ((packet[at + 2]! >> 1) << 15) + (packet[at + 3]! << 7) + (packet[at + 4]! >> 1);
}

/** Distância entre dois instantes, contando a volta do relógio ao zero. */
function elapsed(from: number, to: number): number {
  const distance = (to - from + WRAP) % WRAP;
  return distance > WRAP / 2 ? distance - WRAP : distance;
}

/**
 * Emenda conexões seguidas a uma transmissão MPEG-TS. O servidor costuma recomeçar alguns
 * segundos antes de onde a conexão caiu: o que já passou é descartado, faixa por faixa.
 */
export class TsSplicer {
  private rest: Buffer = Buffer.alloc(0);
  private readonly clocks = new Map<number, number>();
  private readonly held = new Set<number>();

  reconnected(): void {
    this.rest = Buffer.alloc(0);
    for (const pid of this.clocks.keys()) this.held.add(pid);
  }

  push(chunk: Uint8Array): Buffer {
    const data = Buffer.concat([this.rest, chunk]);
    const kept: Buffer[] = [];
    let at = 0;
    while (at + PACKET <= data.length) {
      if (data[at] !== SYNC) {
        at += 1;
        continue;
      }
      const packet = data.subarray(at, at + PACKET);
      if (this.accept(packet)) kept.push(packet);
      at += PACKET;
    }
    this.rest = data.subarray(at);
    return Buffer.concat(kept);
  }

  private accept(packet: Buffer): boolean {
    const pid = packet.readUInt16BE(1) & 0x1fff;
    const clock = clockOf(packet);
    if (this.held.has(pid)) {
      if (clock === null) return false;
      const step = elapsed(this.clocks.get(pid)!, clock);
      if (step <= 0 && step > -MAX_REWIND) return false;
      this.held.delete(pid);
    }
    if (clock !== null) this.clocks.set(pid, clock);
    return true;
  }
}
