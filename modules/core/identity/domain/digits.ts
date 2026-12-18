const DIGIT_LIMIT = 250;

export function digitFromByte(byte: number): string | null {
  if (byte >= DIGIT_LIMIT) {
    return null;
  }
  return String(byte % 10);
}

function digitsFrom(count: number, read: (bytes: Uint8Array) => void): string {
  const digits: string[] = [];
  const bytes = new Uint8Array(count);
  while (digits.length < count) {
    read(bytes);
    for (const byte of bytes) {
      const digit = digitFromByte(byte);
      if (digit === null) {
        continue;
      }
      digits.push(digit);
      if (digits.length === count) {
        break;
      }
    }
  }
  return digits.join("");
}

export function eightDigitsFrom(read: (bytes: Uint8Array) => void): string {
  return digitsFrom(8, read);
}

// A parishioner's code is six digits: the installed Parish Hub app accepts exactly six (ADR 0039).
export function sixDigitsFrom(read: (bytes: Uint8Array) => void): string {
  return digitsFrom(6, read);
}
