import type { NoiseSocket } from 'hyperdht';
import { StringDecoder } from 'node:string_decoder';
import { TypedEmitter } from '../util/TypedEmitter.js';
import { createLogger, errorMessage } from '../util/logger.js';

const log = createLogger('room');

const MAX_LINE = 256 * 1024;
/** Os convidados enviam `ping` a cada 2 s; sem nada por este tempo, a conexão caiu. */
const SILENCE_TIMEOUT_MS = 15_000;

type RoomConnectionEvents = {
  message: [unknown];
  close: [];
};

/** Mensagens JSON, uma por linha, sobre a conexão criptografada entre dois participantes. */
export class RoomConnection extends TypedEmitter<RoomConnectionEvents> {
  private readonly decoder = new StringDecoder('utf8');
  private buffer = '';
  private lastReceivedAt = Date.now();
  private closed = false;
  private readonly watchdog: NodeJS.Timeout;

  constructor(readonly socket: NoiseSocket) {
    super();
    socket.setKeepAlive(5_000);
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (err: Error) => log.debug(`Conexão da sala: ${errorMessage(err)}`));
    socket.on('end', () => socket.end());
    socket.on('close', () => this.onClose());
    this.watchdog = setInterval(() => {
      if (Date.now() - this.lastReceivedAt > SILENCE_TIMEOUT_MS) this.destroy();
    }, 2_000);
  }

  send(message: object): void {
    if (!this.closed && !this.socket.destroyed) this.socket.write(`${JSON.stringify(message)}\n`);
  }

  /** Encerra depois de entregar o que já foi enviado. */
  end(): void {
    if (this.closed) return;
    this.socket.end();
    setTimeout(() => this.destroy(), 1_000).unref();
  }

  destroy(): void {
    this.socket.destroy();
  }

  private onData(chunk: Buffer): void {
    this.lastReceivedAt = Date.now();
    this.buffer += this.decoder.write(chunk);
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0 && !this.closed) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        this.destroy();
        return;
      }
      this.emit('message', message);
      newline = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > MAX_LINE) this.destroy();
  }

  private onClose(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.watchdog);
    this.emit('close');
  }
}
