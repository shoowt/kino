import net from 'node:net';
import { TypedEmitter } from '../util/TypedEmitter.js';

export class MpvCommandError extends Error {
  constructor(
    readonly command: unknown[],
    readonly mpvError: string,
  ) {
    super(`mpv: comando ${JSON.stringify(command[0])} falhou (${mpvError}).`);
    this.name = 'MpvCommandError';
  }
}

export class MpvConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MpvConnectionError';
  }
}

export interface MpvEvent {
  event: string;
  [key: string]: unknown;
}

export interface MpvPropertyChange {
  id: number;
  name: string;
  data: unknown;
}

type MpvIpcEvents = {
  event: [MpvEvent];
  'property-change': [MpvPropertyChange];
  close: [];
};

interface PendingRequest {
  command: unknown[];
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Cliente do protocolo JSON IPC do MPV (`--input-ipc-server`).
 * Funciona com named pipes no Windows (`\\.\pipe\nome`) e sockets Unix no Linux.
 * Cada comando recebe um `request_id` para correlacionar a resposta.
 */
export class MpvIpc extends TypedEmitter<MpvIpcEvents> {
  private socket: net.Socket | null = null;
  private buffer = '';
  private nextRequestId = 1;
  private nextObserverId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly observers = new Map<number, string>();

  constructor(
    private readonly socketPath: string,
    private readonly commandTimeoutMs = 10_000,
  ) {
    super();
  }

  get connected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  /** Conecta com novas tentativas enquanto o MPV cria o socket. */
  async connect(timeoutMs = 10_000, retryDelayMs = 100): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastError: Error | null = null;
    while (Date.now() < deadline) {
      try {
        await this.connectOnce();
        return;
      } catch (err) {
        lastError = err as Error;
        await new Promise((r) => setTimeout(r, retryDelayMs));
      }
    }
    throw new MpvConnectionError(
      `Não foi possível conectar ao IPC do mpv em ${this.socketPath}: ${lastError?.message ?? 'tempo esgotado'}`,
    );
  }

  /** Envia um comando e resolve com o campo `data` da resposta. */
  command<T = unknown>(...command: unknown[]): Promise<T> {
    const socket = this.socket;
    if (!socket || socket.destroyed) return Promise.reject(new MpvConnectionError('IPC do mpv desconectado.'));

    const requestId = this.nextRequestId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new MpvCommandError(command, 'timeout'));
      }, this.commandTimeoutMs);
      this.pending.set(requestId, { command, resolve: resolve as (d: unknown) => void, reject, timer });
      socket.write(`${JSON.stringify({ command, request_id: requestId })}\n`, (err) => {
        if (!err) return;
        clearTimeout(timer);
        this.pending.delete(requestId);
        reject(new MpvConnectionError(`Falha ao escrever no IPC: ${err.message}`));
      });
    });
  }

  getProperty<T = unknown>(name: string): Promise<T> {
    return this.command<T>('get_property', name);
  }

  async setProperty(name: string, value: unknown): Promise<void> {
    await this.command('set_property', name, value);
  }

  /** Passa a receber `property-change` para a propriedade. Retorna o id do observador. */
  async observeProperty(name: string): Promise<number> {
    const id = this.nextObserverId++;
    this.observers.set(id, name);
    await this.command('observe_property', id, name);
    return id;
  }

  close(): void {
    const socket = this.socket;
    this.socket = null;
    socket?.destroy();
  }

  private connectOnce(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(this.socketPath);
      const onError = (err: Error): void => {
        socket.destroy();
        reject(err);
      };
      socket.once('error', onError);
      socket.once('connect', () => {
        socket.off('error', onError);
        socket.setEncoding('utf8');
        this.attach(socket);
        resolve();
      });
    });
  }

  private attach(socket: net.Socket): void {
    this.socket = socket;
    this.buffer = '';
    socket.on('data', (chunk: string) => this.onData(chunk));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      if (this.socket === socket) this.socket = null;
      for (const [id, pending] of this.pending) {
        clearTimeout(pending.timer);
        pending.reject(new MpvConnectionError('IPC do mpv encerrado.'));
        this.pending.delete(id);
      }
      this.observers.clear();
      this.emit('close');
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > 0) this.onLine(line);
      newline = this.buffer.indexOf('\n');
    }
  }

  private onLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof message.request_id === 'number' && typeof message.error === 'string' && !('event' in message)) {
      const pending = this.pending.get(message.request_id);
      if (!pending) return;
      this.pending.delete(message.request_id);
      clearTimeout(pending.timer);
      if (message.error === 'success') pending.resolve(message.data);
      else pending.reject(new MpvCommandError(pending.command, message.error));
      return;
    }

    if (typeof message.event !== 'string') return;
    if (message.event === 'property-change' && typeof message.name === 'string') {
      this.emit('property-change', {
        id: typeof message.id === 'number' ? message.id : 0,
        name: message.name,
        data: message.data,
      });
      return;
    }
    this.emit('event', message as MpvEvent);
  }
}
