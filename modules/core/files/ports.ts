export type HeadResult =
  | { readonly status: "found"; readonly size: number; readonly etag: string }
  // The task role has no s3:ListBucket, so S3 answers 403 for an absent key as well as 404.
  // The adapter maps both to "missing".
  | { readonly status: "missing" };

export interface PresignPostInput {
  readonly key: string;
  readonly contentType: string;
  readonly minBytes: number;
  readonly maxBytes: number;
  readonly expiresSeconds: number;
}

export interface PresignedPost {
  readonly url: string;
  readonly fields: Readonly<Record<string, string>>;
}

export interface CopyInput {
  readonly fromKey: string;
  readonly toKey: string;
  /** CopySourceIfMatch: the copy fails unless the source still has this ETag. Always required. */
  readonly ifMatchEtag: string;
}

export interface PublicCopyInput {
  readonly fromKey: string;
  readonly toKey: string;
  readonly contentType: string;
  readonly cacheControl: string;
  /** CopySourceIfMatch on the private source. Always required. */
  readonly ifMatchEtag: string;
}

export interface PresignGetInput {
  readonly key: string;
  readonly expiresSeconds: number;
  readonly filename: string;
  readonly contentType: string;
  /** "inline" opens the PDF in the browser; "attachment" saves it. */
  readonly disposition: "inline" | "attachment";
  /** The Cache-Control the response carries. Absent leaves S3's default. */
  readonly cacheControl?: string;
}

/** The first bytes of an object, or "changed" when its ETag is no longer the one given. */
export type PrefixResult =
  { readonly status: "ok"; readonly bytes: Uint8Array } | { readonly status: "changed" };

/** A byte range: the last `suffix` bytes, or the inclusive range from `start` to `end`. */
export type ByteRange =
  { readonly suffix: number } | { readonly start: number; readonly end: number };

/** The private bucket and the public bucket, in Sydney. */
export interface ObjectStore {
  presignPost(input: PresignPostInput): Promise<PresignedPost>;
  head(key: string): Promise<HeadResult>;
  /** A ranged GET pinned with IfMatch, so the bytes read belong to the ETag that was recorded. */
  readPrefix(key: string, bytes: number, ifMatchEtag: string): Promise<PrefixResult>;
  /**
   * A ranged GET pinned with IfMatch, like readPrefix. A read without an ETag is refused by the
   * adapter and the fake: the bytes must belong to the ETag that is recorded.
   */
  readRange(
    key: string,
    range: ByteRange,
    options: { readonly ifMatchEtag: string },
  ): Promise<PrefixResult>;
  copy(input: CopyInput): Promise<void>;
  delete(key: string): Promise<void>;
  presignGet(input: PresignGetInput): Promise<string>;
  /** Copies from the private bucket to the public bucket. */
  putPublicCopy(input: PublicCopyInput): Promise<void>;
  deletePublic(key: string): Promise<void>;
}

export interface PublicFileCdn {
  /** One invalidation for every path given. */
  invalidate(paths: readonly string[]): Promise<void>;
}

/** Log fields are limited to IDs, purpose, size, outcome and error class (rule 5). */
export interface FilesLogEvent {
  readonly event: string;
  readonly fileId?: string;
  readonly purpose?: string;
  readonly size?: number;
  readonly outcome?: string;
  readonly errorClass?: string;
  readonly count?: number;
}

export interface FilesLogger {
  log(event: FilesLogEvent): void;
}
