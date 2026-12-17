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
