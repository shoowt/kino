declare module 'hyperdht' {
  import type { Duplex } from 'node:stream';

  export interface KeyPair {
    publicKey: Buffer;
    secretKey: Buffer;
  }

  /** Conexão criptografada (Noise) entre dois pares. */
  export interface NoiseSocket extends Duplex {
    readonly remotePublicKey: Buffer;
    /** Hash da negociação: igual nos dois lados e único por conexão. */
    readonly handshakeHash: Buffer;
    setKeepAlive(ms: number): void;
  }

  export interface DhtServer {
    listen(keyPair: KeyPair): Promise<void>;
    close(): Promise<void>;
  }

  export default class HyperDHT {
    constructor(options?: { bootstrap?: string[] });
    static keyPair(seed?: Buffer): KeyPair;
    createServer(onConnection: (socket: NoiseSocket) => void): DhtServer;
    /** `firewall` retorna `true` para recusar a conexão antes de ela abrir. */
    createServer(options: { firewall?: (remotePublicKey: Buffer) => boolean }, onConnection: (socket: NoiseSocket) => void): DhtServer;
    connect(publicKey: Buffer, options?: { keyPair?: KeyPair }): NoiseSocket;
    destroy(options?: { force?: boolean }): Promise<void>;
  }
}
