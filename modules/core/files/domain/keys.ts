const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface KeyScope {
  readonly orgId: string;
  readonly communityId: string;
}

function requireUuid(value: unknown): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new Error("invalid_key_part");
  }
  return value.toLowerCase();
}

/** Where a browser upload lands, before it is checked. */
export function uploadKey(scope: KeyScope, uploadId: string): string {
  return `uploads/${requireUuid(scope.orgId)}/${requireUuid(scope.communityId)}/${requireUuid(uploadId)}`;
}

/** Where a checked file lives once a save has attached it. */
export function fileKey(scope: KeyScope, fileId: string): string {
  return `files/${requireUuid(scope.orgId)}/${requireUuid(scope.communityId)}/${requireUuid(fileId)}`;
}

/** The object key of a public copy. The id is random and unrelated to the file ID. */
export function publicKey(randomId: string, extension: PublicExtension = "pdf"): string {
  if (!PUBLIC_EXTENSIONS.includes(extension)) {
    throw new Error("invalid_key_part");
  }
  return `p/${requireUuid(randomId)}.${extension}`;
}

/** The file name extension of a public copy, which the CDN uses to choose the content type. */
export const PUBLIC_EXTENSIONS = ["pdf", "png", "jpg", "webp"] as const;
export type PublicExtension = (typeof PUBLIC_EXTENSIONS)[number];

const EXTENSION_OF: Readonly<Record<string, PublicExtension>> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

/** The extension for a content type, or null for a type with no public copy. */
export function extensionFor(contentType: string): PublicExtension | null {
  return Object.hasOwn(EXTENSION_OF, contentType) ? (EXTENSION_OF[contentType] ?? null) : null;
}

const PUBLIC_KEY_RE =
  /^p\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:pdf|png|jpg|webp)$/i;

export function isPublicKey(value: unknown): value is string {
  return typeof value === "string" && PUBLIC_KEY_RE.test(value);
}

/** The extension a download name carries, for each of the eleven types a visitor may attach. */
export const DOWNLOAD_EXTENSIONS = [
  "pdf",
  "png",
  "jpg",
  "gif",
  "webp",
  "doc",
  "docx",
  "xls",
  "xlsx",
  "txt",
  "csv",
] as const;
export type DownloadExtension = (typeof DOWNLOAD_EXTENSIONS)[number];

const DOWNLOAD_EXTENSION_OF: Readonly<Record<string, DownloadExtension>> = {
  "application/pdf": "pdf",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/msword": "doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.ms-excel": "xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "text/plain": "txt",
  "text/csv": "csv",
};

/**
 * The extension of a download name for a verified content type, or null for a type outside the
 * eleven. It is separate from `extensionFor`, which feeds public keys and must not grow.
 */
export function downloadExtensionFor(contentType: string): DownloadExtension | null {
  return Object.hasOwn(DOWNLOAD_EXTENSION_OF, contentType)
    ? (DOWNLOAD_EXTENSION_OF[contentType] ?? null)
    : null;
}

/**
 * The one list of types a browser shows inline (N1, decided). Every other type is saved. A later
 * decision about N1 changes this list and nothing else.
 */
export const INLINE_CONTENT_TYPES: readonly string[] = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
];

/** The disposition a link gets: inline only for a listed type the caller asked to show inline. */
export function dispositionFor(
  contentType: string,
  requested: "inline" | "attachment",
): "inline" | "attachment" {
  return requested === "inline" && INLINE_CONTENT_TYPES.includes(contentType)
    ? "inline"
    : "attachment";
}
