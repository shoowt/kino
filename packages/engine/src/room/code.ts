import { createHmac, randomInt, scrypt, timingSafeEqual } from 'node:crypto';

/** Sem 0/O e 1/I/L, para o código poder ser ditado. */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const CODE_LENGTH = 10;

export interface RoomSecrets {
  /** Semente do par de chaves do anfitrião: quem tem o código sabe a quem se conectar. */
  seed: Buffer;
  /** Chave com que o convidado prova que conhece o código. */
  authKey: Buffer;
}

export function generateRoomCode(): string {
  return Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
}

/** Aceita minúsculas, espaços e hífens. Retorna `null` se não for um código possível. */
export function normalizeRoomCode(input: string): string | null {
  const code = input.toUpperCase().replace(/[\s-]/g, '');
  return code.length === CODE_LENGTH && [...code].every((ch) => ALPHABET.includes(ch)) ? code : null;
}

export function formatRoomCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** Deriva as chaves da sala. O scrypt encarece tentar adivinhar códigos. */
export async function deriveRoomSecrets(code: string): Promise<RoomSecrets> {
  const key = await new Promise<Buffer>((resolve, reject) => {
    scrypt(code, 'kino-room-v1', 64, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (err, out) =>
      err ? reject(err) : resolve(out),
    );
  });
  return { seed: key.subarray(0, 32), authKey: key.subarray(32) };
}

/** Prova ligada à conexão atual: não pode ser reaproveitada em outra. */
export function roomProof(authKey: Buffer, handshakeHash: Buffer): string {
  return createHmac('sha256', authKey).update(handshakeHash).digest('hex');
}

export function verifyRoomProof(authKey: Buffer, handshakeHash: Buffer, proof: string): boolean {
  const expected = Buffer.from(roomProof(authKey, handshakeHash));
  const received = Buffer.from(proof);
  return expected.length === received.length && timingSafeEqual(expected, received);
}
