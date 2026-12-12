import { SupportError } from "./error.js";

export interface ListCursor {
  createdAt: Date;
  id: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ENCODED_RE = /^[A-Za-z0-9_-]{1,1024}$/;

// The cursor is opaque: base64url of {"c": ISO time, "i": request id}. It holds a position in the
// list and nothing about a person.
export function encodeCursor(cursor: ListCursor): string {
  const payload = JSON.stringify({ c: cursor.createdAt.toISOString(), i: cursor.id });
  return Buffer.from(payload, "utf8").toString("base64url");
}

// A cursor that is not one this module made is refused before it reaches SQL.
export function decodeCursor(value: unknown): ListCursor {
  if (typeof value !== "string" || !ENCODED_RE.test(value)) {
    throw new SupportError("invalid_input");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new SupportError("invalid_input");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new SupportError("invalid_input");
  }
  const { c, i } = parsed as { c?: unknown; i?: unknown };
  if (typeof c !== "string" || typeof i !== "string" || !ISO_RE.test(c) || !UUID_RE.test(i)) {
    throw new SupportError("invalid_input");
  }
  const createdAt = new Date(c);
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== c) {
    throw new SupportError("invalid_input");
  }
  const decoded = { createdAt, id: i };
  // Only the exact text this module made: a trailing character the decoder ignores is refused.
  if (encodeCursor(decoded) !== value) {
    throw new SupportError("invalid_input");
  }
  return decoded;
}
