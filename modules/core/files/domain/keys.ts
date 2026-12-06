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
export function publicKey(randomId: string): string {
  return `p/${requireUuid(randomId)}.pdf`;
}

const PUBLIC_KEY_RE = /^p\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.pdf$/i;

export function isPublicKey(value: unknown): value is string {
  return typeof value === "string" && PUBLIC_KEY_RE.test(value);
}
