import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type {
  ByteRange,
  FilesLogEvent,
  HeadResult,
  ObjectStore,
  PrefixResult,
  PresignGetInput,
  PresignPostInput,
  PresignedPost,
  PublicCopyInput,
  CopyInput,
} from "@community-hub/files";

export const FILES_REGION = "ap-southeast-2";
export const DEFAULT_DEADLINE_MS = 5000;

const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * An S3 or CloudFront call failed. Carries a class name and nothing else: the SDK's message and
 * cause can hold a bucket name or an object key, so neither is kept.
 */
export class FilesFailed extends Error {
  readonly errorClass: string;

  constructor(errorClass: string) {
    super("files_failed");
    this.name = "FilesFailed";
    this.errorClass = errorClass;
  }
}

/** The caught error's class name, or "timeout" for an abort. Never reads the message. */
export function errorClassOf(error: unknown): string {
  try {
    if (!(error instanceof Error)) {
      return "Error";
    }
    const name: unknown = error.name;
    if (name === "AbortError" || name === "TimeoutError") {
      return "timeout";
    }
    return typeof name === "string" && ERROR_CLASS.test(name) ? name : "Error";
  } catch {
    return "Error";
  }
}

function statusOf(error: unknown): number | undefined {
  try {
    if (error !== null && typeof error === "object" && "$metadata" in error) {
      const meta = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata;
      return typeof meta?.httpStatusCode === "number" ? meta.httpStatusCode : undefined;
    }
  } catch {
    // fall through
  }
  return undefined;
}

/** An S3 client for the Sydney region with virtual-hosted addressing (rule 1, spec setting 11). */
export function createS3Client(credentials?: {
  accessKeyId: string;
  secretAccessKey: string;
}): S3Client {
  return new S3Client({
    region: FILES_REGION,
    forcePathStyle: false,
    maxAttempts: 2,
    ...(credentials === undefined ? {} : { credentials }),
  });
}

export interface S3ObjectStoreOptions {
  readonly client: S3Client;
  readonly bucket: string;
  readonly publicBucket: string;
  readonly log: (event: FilesLogEvent) => void;
  readonly deadlineMs?: number;
}

/** A suffix is as given; an inclusive range needs safe integers, a start from 0, and an end at or after it. */
function validRange(range: ByteRange): boolean {
  if ("suffix" in range) {
    return true;
  }
  return (
    Number.isSafeInteger(range.start) &&
    Number.isSafeInteger(range.end) &&
    range.start >= 0 &&
    range.end >= range.start
  );
}

export function createS3ObjectStore(options: S3ObjectStoreOptions): ObjectStore {
  const { client, bucket, publicBucket } = options;
  const deadlineMs = options.deadlineMs ?? DEFAULT_DEADLINE_MS;

  const sender = client as unknown as {
    send: (command: unknown, options: { abortSignal: AbortSignal }) => Promise<unknown>;
  };

  async function send<T>(command: unknown): Promise<T> {
    return (await sender.send(command, { abortSignal: AbortSignal.timeout(deadlineMs) })) as T;
  }

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw new FilesFailed(errorClassOf(error));
    }
  }

  /** A ranged GET pinned with IfMatch: the bytes read belong to the ETag given (spec, C. Uploads). */
  async function readRange(
    key: string,
    range: ByteRange,
    options: { readonly ifMatchEtag: string },
  ): Promise<PrefixResult> {
    if (typeof options.ifMatchEtag !== "string" || options.ifMatchEtag === "") {
      throw new Error("readRange needs the checked ETag");
    }
    // A NaN, negative or backwards range makes an invalid Range header, which S3 answers with the
    // whole object. Refused here, before any request.
    if (!validRange(range)) {
      throw new Error("readRange needs a valid byte range");
    }
    const header =
      "suffix" in range ? `bytes=-${range.suffix}` : `bytes=${range.start}-${range.end}`;
    try {
      const result = await send<{ Body?: { transformToByteArray(): Promise<Uint8Array> } }>(
        new GetObjectCommand({
          Bucket: bucket,
          Key: key,
          Range: header,
          IfMatch: options.ifMatchEtag,
        }),
      );
      if (result.Body === undefined) {
        throw new FilesFailed("Error");
      }
      return { status: "ok", bytes: await result.Body.transformToByteArray() };
    } catch (error) {
      if (error instanceof FilesFailed) {
        throw error;
      }
      // 412: the object is no longer the one whose ETag was recorded.
      if (errorClassOf(error) === "PreconditionFailed" || statusOf(error) === 412) {
        return { status: "changed" };
      }
      throw new FilesFailed(errorClassOf(error));
    }
  }

  return {
    presignPost(input: PresignPostInput): Promise<PresignedPost> {
      return run(async () => {
        const post = await createPresignedPost(client, {
          Bucket: bucket,
          Key: input.key,
          Conditions: [
            ["content-length-range", input.minBytes, input.maxBytes],
            ["eq", "$Content-Type", input.contentType],
          ],
          Fields: { "Content-Type": input.contentType },
          Expires: input.expiresSeconds,
        });
        return { url: post.url, fields: post.fields };
      });
    },

    async head(key: string): Promise<HeadResult> {
      try {
        const result = await send<{ ContentLength?: number; ETag?: string }>(
          new HeadObjectCommand({ Bucket: bucket, Key: key }),
        );
        if (typeof result.ContentLength !== "number" || typeof result.ETag !== "string") {
          throw new FilesFailed("Error");
        }
        return { status: "found", size: result.ContentLength, etag: result.ETag };
      } catch (error) {
        if (error instanceof FilesFailed) {
          throw error;
        }
        // The task role has no s3:ListBucket, so S3 answers 403 for an absent key as well as 404.
        // Both mean "missing". The log says which one came back, and carries no key or bucket.
        const name = errorClassOf(error);
        const status = statusOf(error);
        if (name === "NotFound" || status === 404) {
          options.log({
            event: "files.store.head_missing",
            outcome: "missing",
            errorClass: "head_not_found",
          });
          return { status: "missing" };
        }
        if (name === "Forbidden" || status === 403) {
          options.log({
            event: "files.store.head_missing",
            outcome: "missing",
            errorClass: "head_forbidden",
          });
          return { status: "missing" };
        }
        throw new FilesFailed(name);
      }
    },

    readPrefix(key: string, bytes: number, ifMatchEtag: string): Promise<PrefixResult> {
      return readRange(key, { start: 0, end: bytes - 1 }, { ifMatchEtag });
    },

    readRange,

    copy(input: CopyInput): Promise<void> {
      return run(async () => {
        await send(
          new CopyObjectCommand({
            Bucket: bucket,
            Key: input.toKey,
            CopySource: `${bucket}/${input.fromKey}`,
            CopySourceIfMatch: input.ifMatchEtag,
          }),
        );
      });
    },

    delete(key: string): Promise<void> {
      return run(async () => {
        await send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
      });
    },

    presignGet(input: PresignGetInput): Promise<string> {
      return run(() =>
        getSignedUrl(
          client,
          new GetObjectCommand({
            Bucket: bucket,
            Key: input.key,
            ResponseContentDisposition: `${input.disposition}; filename="${input.filename}"`,
            ResponseContentType: input.contentType,
            // Only the purposes that ask for it: an absent header is left to S3's default.
            ...(input.cacheControl === undefined
              ? {}
              : { ResponseCacheControl: input.cacheControl }),
          }),
          { expiresIn: input.expiresSeconds },
        ),
      );
    },

    putPublicCopy(input: PublicCopyInput): Promise<void> {
      return run(async () => {
        await send(
          new CopyObjectCommand({
            Bucket: publicBucket,
            Key: input.toKey,
            CopySource: `${bucket}/${input.fromKey}`,
            CopySourceIfMatch: input.ifMatchEtag,
            MetadataDirective: "REPLACE",
            ContentType: input.contentType,
            CacheControl: input.cacheControl,
          }),
        );
      });
    },

    deletePublic(key: string): Promise<void> {
      return run(async () => {
        await send(new DeleteObjectCommand({ Bucket: publicBucket, Key: key }));
      });
    },
  };
}
