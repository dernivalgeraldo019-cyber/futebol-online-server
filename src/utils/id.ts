import { randomBytes, randomInt } from 'node:crypto';

/** Caracteres sem ambiguidade (sem 0/O, 1/I/L). */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export function newId(prefix = 'p'): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

export function newToken(): string {
  return randomBytes(24).toString('base64url');
}

export function newRoomCode(length = 6): string {
  let code = '';
  for (let i = 0; i < length; i++) {
    code += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)];
  }
  return code;
}

export function sanitizeName(raw: unknown, fallback = 'Jogador'): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 20);
  return cleaned.length > 0 ? cleaned : fallback;
}
