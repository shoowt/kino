import { createHash } from 'node:crypto';

/** Base32 de Crockford: sem I, L, O e U, que se confundem com outros caracteres. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const KEY_BYTES = 32;
/** 256 bits da chave e 14 de verificação, em grupos de 5 bits. */
const CHECK_BITS = 14;
const CODE_LENGTH = (KEY_BYTES * 8 + CHECK_BITS) / 5;

function checksum(key: Buffer): bigint {
  return BigInt(createHash('sha256').update('kino-friend-v1').update(key).digest().readUInt16BE(0) >> (16 - CHECK_BITS));
}

/** Código de amigo: a chave pública, que pode ser passada a qualquer pessoa. */
export function formatFriendCode(publicKey: Buffer): string {
  let value = (BigInt(`0x${publicKey.toString('hex')}`) << BigInt(CHECK_BITS)) | checksum(publicKey);
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code = ALPHABET[Number(value & 31n)] + code;
    value >>= 5n;
  }
  return code;
}

/** Aceita minúsculas, espaços e hífens. Retorna `null` se faltar ou sobrar algo, ou se houver erro de digitação. */
export function parseFriendCode(input: string): Buffer | null {
  const code = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  if (code.length !== CODE_LENGTH) return null;
  let value = 0n;
  for (const ch of code) {
    const digit = ALPHABET.indexOf(ch);
    if (digit < 0) return null;
    value = (value << 5n) | BigInt(digit);
  }
  const key = Buffer.from((value >> BigInt(CHECK_BITS)).toString(16).padStart(KEY_BYTES * 2, '0'), 'hex');
  return key.length === KEY_BYTES && checksum(key) === (value & ((1n << BigInt(CHECK_BITS)) - 1n)) ? key : null;
}
