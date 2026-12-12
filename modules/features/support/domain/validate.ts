import { SupportError } from "./error.js";

export const SUBJECT_MAX = 150;
export const MESSAGE_MAX = 5000;
export const SUPPORT_CATEGORIES = ["question", "problem", "access", "billing", "other"] as const;
export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number];

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// C0 and C1 controls, and the Unicode line and paragraph separators. A message keeps its line
// feeds (after "\r\n" becomes "\n"), so U+000A is the one control it allows.
function hasControl(value: string, allowLineFeed: boolean): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (allowLineFeed && code === 0x0a) {
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function codePoints(text: string): number {
  return Array.from(text).length;
}

function text(value: unknown): string {
  if (typeof value !== "string") {
    throw new SupportError("invalid_input");
  }
  return value;
}

export function parseCategory(value: unknown): SupportCategory {
  const category = text(value);
  const found = SUPPORT_CATEGORIES.find((candidate) => candidate === category);
  if (found === undefined) {
    throw new SupportError("invalid_input");
  }
  return found;
}

// Trimmed, 1 to 150 code points, no control characters.
export function parseSubject(value: unknown): string {
  const subject = text(value).trim();
  if (hasControl(subject, false)) {
    throw new SupportError("invalid_input");
  }
  const length = codePoints(subject);
  if (length < 1 || length > SUBJECT_MAX) {
    throw new SupportError("invalid_input");
  }
  return subject;
}

// Trimmed, 1 to 5,000 code points. "\r\n" is stored as "\n"; any other control character is
// refused.
export function parseMessage(value: unknown): string {
  const message = text(value).replace(/\r\n/g, "\n").trim();
  if (hasControl(message, true)) {
    throw new SupportError("invalid_input");
  }
  const length = codePoints(message);
  if (length < 1 || length > MESSAGE_MAX) {
    throw new SupportError("invalid_input");
  }
  return message;
}

export function parseRequestId(value: unknown): string {
  const id = text(value);
  if (!UUID_RE.test(id)) {
    throw new SupportError("invalid_input");
  }
  return id.toLowerCase();
}
