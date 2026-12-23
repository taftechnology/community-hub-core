/**
 * Content checks by the bytes (spec, C. Uploads). The server never trusts the name, the extension
 * or the declared type's label alone: each declared type has a signature, and the bytes must carry
 * it. Pure functions over bytes the caller has already read, with every read bounded.
 */

/** The first bytes read for a PDF, an image, an OLE2 file, or the head of an Office package. */
export const SIGNATURE_WINDOW_BYTES = 1024;
/** The text window: the first 64 KiB, read with the ETag pinned. */
export const TEXT_WINDOW_BYTES = 65_536;
/** The tail an Office package is checked by: its end record and central directory. */
export const DIRECTORY_WINDOW_BYTES = 65_536;

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export interface ReadPlan {
  /** prefix: a signature at byte 0 or a PDF marker in the head; text: a plain-text window; zip: an Office package. */
  readonly kind: "prefix" | "text" | "zip";
  /** The bytes to read from the start of the object (fewer when the object is smaller). */
  readonly head: number;
  /** The bytes to read from the end of the object, for an Office package; 0 otherwise. */
  readonly tail: number;
}

const PLANS: ReadonlyMap<string, ReadPlan> = new Map<string, ReadPlan>([
  ["application/pdf", { kind: "prefix", head: SIGNATURE_WINDOW_BYTES, tail: 0 }],
  ["image/png", { kind: "prefix", head: SIGNATURE_WINDOW_BYTES, tail: 0 }],
  ["image/jpeg", { kind: "prefix", head: SIGNATURE_WINDOW_BYTES, tail: 0 }],
  ["image/webp", { kind: "prefix", head: SIGNATURE_WINDOW_BYTES, tail: 0 }],
  ["image/gif", { kind: "prefix", head: SIGNATURE_WINDOW_BYTES, tail: 0 }],
  ["application/msword", { kind: "prefix", head: SIGNATURE_WINDOW_BYTES, tail: 0 }],
  ["application/vnd.ms-excel", { kind: "prefix", head: SIGNATURE_WINDOW_BYTES, tail: 0 }],
  [DOCX, { kind: "zip", head: SIGNATURE_WINDOW_BYTES, tail: DIRECTORY_WINDOW_BYTES }],
  [XLSX, { kind: "zip", head: SIGNATURE_WINDOW_BYTES, tail: DIRECTORY_WINDOW_BYTES }],
  ["text/plain", { kind: "text", head: TEXT_WINDOW_BYTES, tail: 0 }],
  ["text/csv", { kind: "text", head: TEXT_WINDOW_BYTES, tail: 0 }],
]);

/** The read a declared type needs, or null for a type the server does not accept. */
export function readPlan(contentType: string): ReadPlan | null {
  return PLANS.get(contentType) ?? null;
}

export interface ContentInput {
  /** The object's size in bytes, from HEAD. */
  readonly size: number;
  /** The first min(size, head) bytes of the object. */
  readonly head: Uint8Array;
  /** The last min(size, tail) bytes of the object, for an Office package; empty otherwise. */
  readonly tail: Uint8Array;
}

const PDF_MARKER = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const GIF87A = [0x47, 0x49, 0x46, 0x38, 0x37, 0x61];
const GIF89A = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const OLE2 = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const LOCAL_HEADER = [0x50, 0x4b, 0x03, 0x04];
const END_RECORD = [0x50, 0x4b, 0x05, 0x06];
const CENTRAL_HEADER = [0x50, 0x4b, 0x01, 0x02];
const END_RECORD_LENGTH = 22;
const CENTRAL_HEADER_LENGTH = 46;
/** Macro parts, matched by their base name in any folder. */
const MACRO_PARTS: ReadonlySet<string> = new Set([
  "vbaproject.bin",
  "vbadata.xml",
  "vbaprojectsignature.bin",
]);
/** Folders whose parts are OLE objects or ActiveX controls, refused at any depth. */
const REFUSED_FOLDERS: ReadonlySet<string> = new Set(["activex", "embeddings", "macrosheets"]);

/** Every index read in this module is below the length checked by its caller. */
function matchesAt(bytes: Uint8Array, at: number, magic: readonly number[]): boolean {
  if (at < 0 || at + magic.length > bytes.length) {
    return false;
  }
  return magic.every((value, i) => bytes[at + i] === value);
}

function u16(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
}

function u32(bytes: Uint8Array, at: number): number {
  return u16(bytes, at) + u16(bytes, at + 2) * 0x10000;
}

function containsPdfMarker(head: Uint8Array): boolean {
  for (let start = 0; start + PDF_MARKER.length <= head.length; start += 1) {
    if (matchesAt(head, start, PDF_MARKER)) {
      return true;
    }
  }
  return false;
}

/** "RIFF", four size bytes, then "WEBP". */
function isWebp(head: Uint8Array): boolean {
  return (
    matchesAt(head, 0, [0x52, 0x49, 0x46, 0x46]) && matchesAt(head, 8, [0x57, 0x45, 0x42, 0x50])
  );
}

function hasPrefixSignature(head: Uint8Array, contentType: string): boolean {
  switch (contentType) {
    case "application/pdf":
      return containsPdfMarker(head);
    case "image/png":
      return matchesAt(head, 0, PNG);
    case "image/jpeg":
      return matchesAt(head, 0, JPEG);
    case "image/webp":
      return isWebp(head);
    case "image/gif":
      return matchesAt(head, 0, GIF87A) || matchesAt(head, 0, GIF89A);
    case "application/msword":
    case "application/vnd.ms-excel":
      return matchesAt(head, 0, OLE2);
    case DOCX:
    case XLSX:
      return matchesAt(head, 0, LOCAL_HEADER);
    default:
      return false;
  }
}

/** The bytes as Latin-1 characters, so every byte compares as itself. */
function latin1(bytes: Uint8Array, start: number, length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += String.fromCharCode(bytes[start + i] ?? 0);
  }
  return out;
}

/** A byte 0x00 to 0x1F or 0x7F, checked on the raw name before any folding or normalising (A12). */
function hasControlByte(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** ASCII lower case, and a backslash read as a separator. */
function foldName(raw: string): string {
  let out = "";
  for (const ch of raw) {
    const code = ch.charCodeAt(0);
    if (code >= 0x41 && code <= 0x5a) {
      out += String.fromCharCode(code + 32);
    } else {
      out += ch === "\\" ? "/" : ch;
    }
  }
  return out;
}

/**
 * Percent-decodes the escapes of unreserved characters (letters, digits, `-._~`) only: a `%2E` is
 * a dot to the packaging layer, and so is a `.` it is compared with. Other escapes stay as written.
 */
function decodeUnreserved(raw: string): string {
  return raw.replace(/%([0-9a-fA-F]{2})/g, (whole, hex: string) => {
    const ch = String.fromCharCode(Number.parseInt(hex, 16));
    return /[A-Za-z0-9\-._~]/.test(ch) ? ch : whole;
  });
}

/**
 * The name a macro check compares: a backslash is a separator, unreserved escapes are decoded,
 * the name is lower-cased, and a trailing slash, space or NUL is dropped from the whole name and
 * from each path part.
 */
function normaliseName(raw: string): string {
  const folded = foldName(decodeUnreserved(raw.replace(/\\/g, "/")));
  return folded
    .replace(/[/ \0]+$/, "")
    .split("/")
    .map((part) => part.replace(/[ \0]+$/, ""))
    .join("/");
}

/** True for a macro part at any path part, or any part under an OLE or ActiveX folder. */
function isRefusedPart(raw: string): boolean {
  const parts = normaliseName(raw).split("/");
  if (parts.some((part) => MACRO_PARTS.has(part))) {
    return true;
  }
  return parts.slice(0, -1).some((part) => REFUSED_FOLDERS.has(part));
}

/**
 * The central directory check for docx and xlsx (spec, C. Uploads, B1). Works from the entry names
 * only: no inflate, no first-entry rule. `tail` is the last min(size, 64 KiB) bytes.
 */
function hasOfficeDirectory(tail: Uint8Array, size: number, contentType: string): boolean {
  const tailStart = size - tail.length;
  // The end record is the last one whose comment reaches exactly the end of the object.
  let end = -1;
  for (let at = tail.length - END_RECORD_LENGTH; at >= 0 && end < 0; at -= 1) {
    if (
      matchesAt(tail, at, END_RECORD) &&
      at + END_RECORD_LENGTH + u16(tail, at + 20) === tail.length
    ) {
      end = at;
    }
  }
  if (end < 0) {
    return false;
  }
  if (u16(tail, end + 4) !== 0 || u16(tail, end + 6) !== 0) {
    return false;
  }
  const onDisk = u16(tail, end + 8);
  const total = u16(tail, end + 10);
  if (onDisk !== total) {
    return false;
  }
  // The directory must start inside the window and end exactly where the end record starts. Any
  // other bytes between the two are data that a lenient zip reader lists and this check never sees.
  // One that starts before the window does not fit in it, and is refused. A zip64 locator right
  // before the end record means a zip64 end record sits in the bytes this check does not parse.
  const directorySize = u32(tail, end + 12);
  const start = u32(tail, end + 16) - tailStart;
  if (
    start < 0 ||
    start + directorySize !== end ||
    matchesAt(tail, end - 20, [0x50, 0x4b, 0x06, 0x07])
  ) {
    return false;
  }

  const names = new Set<string>();
  const stop = start + directorySize;
  let at = start;
  let count = 0;
  while (at < stop) {
    if (at + CENTRAL_HEADER_LENGTH > stop || !matchesAt(tail, at, CENTRAL_HEADER)) {
      return false;
    }
    const nameLength = u16(tail, at + 28);
    const next = at + CENTRAL_HEADER_LENGTH + nameLength + u16(tail, at + 30) + u16(tail, at + 32);
    if (next > stop) {
      return false;
    }
    const raw = latin1(tail, at + CENTRAL_HEADER_LENGTH, nameLength);
    if (hasControlByte(raw)) {
      return false;
    }
    const name = foldName(raw);
    if (names.has(name) || isRefusedPart(raw)) {
      return false;
    }
    names.add(name);
    count += 1;
    at = next;
  }
  if (count !== total || !names.has("[content_types].xml")) {
    return false;
  }
  const body = contentType === DOCX ? "word/" : "xl/";
  return [...names].some((name) => name.startsWith(body));
}

/** A copy of the bytes, read one index at a time, so the caller's view is never sliced. */
function copyOf(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i += 1) {
    out[i] = bytes[i] ?? 0;
  }
  return out;
}

/** Drops a multi-byte character cut by the window's end, which is allowed when the file goes on. */
function withoutCutTail(bytes: Uint8Array): Uint8Array {
  for (let back = 1; back <= 3 && back <= bytes.length; back += 1) {
    const value = bytes[bytes.length - back] ?? 0;
    if ((value & 0xc0) === 0x80) {
      continue;
    }
    const need = value >= 0xf0 ? 4 : value >= 0xe0 ? 3 : value >= 0xc0 ? 2 : 1;
    return need > back ? bytes.subarray(0, bytes.length - back) : bytes;
  }
  return bytes;
}

/** Control bytes other than tab, line feed and carriage return, and valid UTF-8, in the window. */
function isPlainText(head: Uint8Array, partial: boolean): boolean {
  const scan = Math.min(head.length, TEXT_WINDOW_BYTES);
  for (let i = 0; i < scan; i += 1) {
    const value = head[i] ?? 0;
    if ((value < 0x20 && value !== 0x09 && value !== 0x0a && value !== 0x0d) || value === 0x7f) {
      return false;
    }
  }
  const bytes = copyOf(head);
  try {
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      partial ? withoutCutTail(bytes) : bytes,
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * True when the bytes carry the signature of the declared content type. A type with no plan, a
 * read of the wrong length, or bytes that do not match is refused (false). Never throws.
 */
export function checkContent(contentType: string, input: ContentInput): boolean {
  const plan = readPlan(contentType);
  if (plan === null || !Number.isInteger(input.size) || input.size < 1) {
    return false;
  }
  if (input.head.length !== Math.min(input.size, plan.head)) {
    return false;
  }
  if (input.tail.length !== (plan.tail === 0 ? 0 : Math.min(input.size, plan.tail))) {
    return false;
  }
  if (plan.kind === "text") {
    return isPlainText(input.head, input.size > input.head.length);
  }
  if (!hasPrefixSignature(input.head, contentType)) {
    return false;
  }
  return plan.kind === "zip" ? hasOfficeDirectory(input.tail, input.size, contentType) : true;
}
