const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";
const ALPHABET_LEN = ALPHABET.length; // 36
/** Largest multiple of 36 < 256 (36 * 7 = 252) to avoid modulo bias. */
const MAX_UNBIASED_BYTE = Math.floor(256 / ALPHABET_LEN) * ALPHABET_LEN;
const RANDOM_LENGTH = 10;

export function newId(prefix: string): string {
  const chars: string[] = [];
  const buf = new Uint8Array(RANDOM_LENGTH * 2);

  while (chars.length < RANDOM_LENGTH) {
    globalThis.crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && chars.length < RANDOM_LENGTH; i++) {
      const byte = buf[i]!;
      if (byte < MAX_UNBIASED_BYTE) {
        chars.push(ALPHABET[byte % ALPHABET_LEN]!);
      }
    }
  }

  const suffix = chars.join("");
  return prefix ? `${prefix}_${suffix}` : suffix;
}
