declare module 'torrent-stream' {
  import type { EventEmitter } from 'node:events';
  import type { Readable } from 'node:stream';

  namespace torrentStream {
    interface Options {
      connections?: number;
      uploads?: number;
      tmp?: string;
      path?: string;
      verify?: boolean;
      dht?: boolean | number;
      tracker?: boolean;
      trackers?: string[];
      storage?: unknown;
    }

    interface ReadStreamOptions {
      start?: number;
      end?: number;
    }

    interface TorrentFile {
      name: string;
      path: string;
      length: number;
      offset: number;
      select(): void;
      deselect(): void;
      createReadStream(options?: ReadStreamOptions): Readable;
    }

    interface Wire {
      peerAddress: string;
    }

    interface Swarm extends EventEmitter {
      wires: Wire[];
      downloaded: number;
      uploaded: number;
      downloadSpeed(): number;
      uploadSpeed(): number;
      add(address: string): void;
    }

    interface Bitfield {
      get(index: number): boolean;
    }

    interface TorrentInfo {
      name: string;
      infoHash: string;
      length: number;
      pieceLength: number;
      lastPieceLength: number;
      pieces: string[];
    }

    interface Engine extends EventEmitter {
      infoHash: string;
      files: TorrentFile[];
      torrent: TorrentInfo | null;
      swarm: Swarm;
      bitfield: Bitfield | null;
      path: string;
      listen(port?: number, callback?: () => void): void;
      connect(address: string): void;
      block(address: string): void;
      remove(keepPieces: boolean, callback: (err?: Error) => void): void;
      remove(callback: (err?: Error) => void): void;
      destroy(callback?: () => void): void;
    }
  }

  function torrentStream(source: string | Buffer, options?: torrentStream.Options): torrentStream.Engine;

  export = torrentStream;
}
