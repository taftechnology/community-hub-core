import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { describe, expect, it, vi } from "vitest";

import type { FilesLogEvent } from "@community-hub/files";

import { createS3Client, createS3ObjectStore, FilesFailed } from "./s3-object-store.js";

const BUCKET = "synthetic-private";
const PUBLIC_BUCKET = "synthetic-public";
const KEY = "uploads/org/community/file";

function setup(options: { deadlineMs?: number } = {}) {
  const client = createS3Client({ accessKeyId: "AKIASYNTHETIC", secretAccessKey: "synthetic" });
  const send = vi.fn();
  (client as unknown as { send: unknown }).send = send;
  const logs: FilesLogEvent[] = [];
  const store = createS3ObjectStore({
    client,
    bucket: BUCKET,
    publicBucket: PUBLIC_BUCKET,
    log: (event) => logs.push(event),
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
  });
  return { client, send, logs, store };
}

function awsError(name: string, status: number): Error {
  const error = new Error(`${name} for ${BUCKET}/${KEY}`);
  error.name = name;
  (error as unknown as { $metadata: { httpStatusCode: number } }).$metadata = {
    httpStatusCode: status,
  };
  return error;
}

describe("createS3Client", () => {
  it("uses the Sydney region and virtual-hosted addressing", async () => {
    const client = createS3Client({ accessKeyId: "AKIASYNTHETIC", secretAccessKey: "synthetic" });
    expect(await client.config.region()).toBe("ap-southeast-2");
    expect(client.config.forcePathStyle).toBe(false);
  });
});

describe("presignPost", () => {
  it("pins key, type, size and ten minutes, and posts to the virtual-hosted Sydney host", async () => {
    const { store } = setup();
    const before = Date.now();
    const post = await store.presignPost({
      key: KEY,
      contentType: "application/pdf",
      minBytes: 1,
      maxBytes: 52_428_800,
      expiresSeconds: 600,
    });
    // Spec setting 11: this origin is the one Terraform passes to the admin CSP as upload_origin.
    expect(new URL(post.url).origin).toBe(`https://${BUCKET}.s3.ap-southeast-2.amazonaws.com`);

    const policy = JSON.parse(Buffer.from(post.fields.Policy ?? "", "base64").toString("utf8")) as {
      expiration: string;
      conditions: unknown[];
    };
    expect(policy.conditions).toContainEqual(["content-length-range", 1, 52_428_800]);
    expect(policy.conditions).toContainEqual({ "Content-Type": "application/pdf" });
    expect(policy.conditions).toContainEqual({ key: KEY });
    expect(policy.conditions).toContainEqual({ bucket: BUCKET });
    const lifetime = Date.parse(policy.expiration) - before;
    expect(lifetime).toBeGreaterThan(590_000);
    expect(lifetime).toBeLessThan(610_000);
    expect(post.fields.key).toBe(KEY);
    expect(post.fields["Content-Type"]).toBe("application/pdf");
  });
});

describe("head", () => {
  it("returns size and ETag for a found object", async () => {
    const { store, send } = setup();
    send.mockResolvedValue({ ContentLength: 1234, ETag: '"abc"' });
    expect(await store.head(KEY)).toEqual({ status: "found", size: 1234, etag: '"abc"' });
    const command = send.mock.calls[0]?.[0] as HeadObjectCommand;
    expect(command).toBeInstanceOf(HeadObjectCommand);
    expect(command.input).toEqual({ Bucket: BUCKET, Key: KEY });
  });

  it("maps NotFound (404) to missing and logs its own code", async () => {
    const { store, send, logs } = setup();
    send.mockRejectedValue(awsError("NotFound", 404));
    expect(await store.head(KEY)).toEqual({ status: "missing" });
    expect(logs).toEqual([
      { event: "files.store.head_missing", outcome: "missing", errorClass: "head_not_found" },
    ]);
  });

  it("maps Forbidden (403) to missing, because the role has no ListBucket, with a different code", async () => {
    const { store, send, logs } = setup();
    send.mockRejectedValue(awsError("Forbidden", 403));
    expect(await store.head(KEY)).toEqual({ status: "missing" });
    expect(logs).toEqual([
      { event: "files.store.head_missing", outcome: "missing", errorClass: "head_forbidden" },
    ]);
    expect(JSON.stringify(logs)).not.toContain(BUCKET);
    expect(JSON.stringify(logs)).not.toContain(KEY);
  });

  it("keeps any other error as an error", async () => {
    const { store, send } = setup();
    send.mockRejectedValue(awsError("InternalError", 500));
    const error = await store.head(KEY).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FilesFailed);
    expect((error as FilesFailed).errorClass).toBe("InternalError");
  });
});

describe("readPrefix", () => {
  it("asks for the first bytes only, pinned to the checked ETag", async () => {
    const { store, send } = setup();
    send.mockResolvedValue({
      Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([1, 2])) },
    });
    expect(await store.readPrefix(KEY, 1024, '"abc"')).toEqual({
      status: "ok",
      bytes: new Uint8Array([1, 2]),
    });
    const command = send.mock.calls[0]?.[0] as GetObjectCommand;
    expect(command).toBeInstanceOf(GetObjectCommand);
    expect(command.input).toEqual({
      Bucket: BUCKET,
      Key: KEY,
      Range: "bytes=0-1023",
      IfMatch: '"abc"',
    });
  });

  it("reports a changed object when S3 answers 412", async () => {
    const { store, send } = setup();
    send.mockRejectedValue(awsError("PreconditionFailed", 412));
    expect(await store.readPrefix(KEY, 1024, '"abc"')).toEqual({ status: "changed" });
  });

  it("fails on any other error", async () => {
    const { store, send } = setup();
    send.mockRejectedValue(awsError("InternalError", 500));
    await expect(store.readPrefix(KEY, 1024, '"abc"')).rejects.toBeInstanceOf(FilesFailed);
  });
});

describe("readRange", () => {
  it("FU-44 sends a byte range or a suffix, always with IfMatch set to the checked ETag", async () => {
    const { store, send } = setup();
    send.mockResolvedValue({
      Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([7])) },
    });
    expect(await store.readRange(KEY, { start: 0, end: 1023 }, { ifMatchEtag: '"abc"' })).toEqual({
      status: "ok",
      bytes: new Uint8Array([7]),
    });
    expect(await store.readRange(KEY, { suffix: 65536 }, { ifMatchEtag: '"abc"' })).toEqual({
      status: "ok",
      bytes: new Uint8Array([7]),
    });
    const [first, second] = send.mock.calls.map((call) => (call[0] as GetObjectCommand).input);
    expect(first).toEqual({ Bucket: BUCKET, Key: KEY, Range: "bytes=0-1023", IfMatch: '"abc"' });
    expect(second).toEqual({ Bucket: BUCKET, Key: KEY, Range: "bytes=-65536", IfMatch: '"abc"' });
  });

  it("FU-44 reports a changed object on 412, and fails without an ETag before any request", async () => {
    const { store, send } = setup();
    send.mockRejectedValue(awsError("PreconditionFailed", 412));
    expect(await store.readRange(KEY, { suffix: 1024 }, { ifMatchEtag: '"abc"' })).toEqual({
      status: "changed",
    });
    send.mockClear();
    await expect(store.readRange(KEY, { suffix: 1 }, undefined as never)).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
  });

  it("FU-44 a read with an empty or missing ETag fails on the guard's own error, before any request", async () => {
    const { store, send } = setup();
    send.mockResolvedValue({
      Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([7])) },
    });
    const unpinned: unknown[] = [{ ifMatchEtag: "" }, {}];
    for (const options of unpinned) {
      send.mockClear();
      await expect(
        store.readRange(KEY, { suffix: 1 }, options as never),
        JSON.stringify(options),
      ).rejects.toThrow("readRange needs the checked ETag");
      expect(send, JSON.stringify(options)).not.toHaveBeenCalled();
    }
  });

  it("FU-44 refuses a range that is not a safe integer, starts below zero, or ends before it starts, with no request sent", async () => {
    const { store, send } = setup();
    send.mockResolvedValue({
      Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([7])) },
    });
    const bad: { start: number; end: number }[] = [
      { start: Number.NaN, end: 10 },
      { start: 0, end: Number.NaN },
      { start: -1, end: 10 },
      { start: 5, end: 4 },
      { start: 0, end: Number.POSITIVE_INFINITY },
      { start: 0.5, end: 10 },
    ];
    for (const range of bad) {
      send.mockClear();
      await expect(
        store.readRange(KEY, range, { ifMatchEtag: '"abc"' }),
        JSON.stringify(range),
      ).rejects.toThrow("readRange needs a valid byte range");
      expect(send, JSON.stringify(range)).not.toHaveBeenCalled();
    }
  });
});

describe("copy", () => {
  it("FU-76 copy sends CopySourceIfMatch with the checked ETag, no ACL, and nothing else that widens access", async () => {
    const { store, send } = setup();
    send.mockResolvedValue({});
    await store.copy({ fromKey: "uploads/a", toKey: "files/a", ifMatchEtag: '"abc"' });
    const command = send.mock.calls[0]?.[0] as CopyObjectCommand;
    expect(command).toBeInstanceOf(CopyObjectCommand);
    expect(command.input).toEqual({
      Bucket: BUCKET,
      Key: "files/a",
      CopySource: `${BUCKET}/uploads/a`,
      CopySourceIfMatch: '"abc"',
    });
    expect(command.input).not.toHaveProperty("ACL");
  });
});

describe("putPublicCopy", () => {
  it("replaces metadata with the PDF type and the one-hour cache header, with no ACL", async () => {
    const { store, send } = setup();
    send.mockResolvedValue({});
    await store.putPublicCopy({
      fromKey: "files/a",
      toKey: "p/x.pdf",
      contentType: "application/pdf",
      cacheControl: "public, max-age=3600",
      ifMatchEtag: '"abc"',
    });
    const command = send.mock.calls[0]?.[0] as CopyObjectCommand;
    expect(command).toBeInstanceOf(CopyObjectCommand);
    // Spec setting 12.
    expect(command.input).toEqual({
      Bucket: PUBLIC_BUCKET,
      Key: "p/x.pdf",
      CopySource: `${BUCKET}/files/a`,
      CopySourceIfMatch: '"abc"',
      MetadataDirective: "REPLACE",
      ContentType: "application/pdf",
      CacheControl: "public, max-age=3600",
    });
    expect(command.input).not.toHaveProperty("ACL");
  });
});

describe("delete", () => {
  it("deletes from the private bucket and the public bucket", async () => {
    const { store, send } = setup();
    send.mockResolvedValue({});
    await store.delete("uploads/a");
    await store.deletePublic("p/x.pdf");
    const first = send.mock.calls[0]?.[0] as DeleteObjectCommand;
    const second = send.mock.calls[1]?.[0] as DeleteObjectCommand;
    expect(first.input).toEqual({ Bucket: BUCKET, Key: "uploads/a" });
    expect(second.input).toEqual({ Bucket: PUBLIC_BUCKET, Key: "p/x.pdf" });
  });
});

describe("presignGet", () => {
  it.each([
    ["inline", 'inline; filename="bulletin.pdf"'],
    ["attachment", 'attachment; filename="bulletin.pdf"'],
  ] as const)(
    "signs a %s link with the filename and type, in Sydney",
    async (disposition, header) => {
      const { store } = setup();
      const url = new URL(
        await store.presignGet({
          key: "files/a",
          expiresSeconds: 300,
          filename: "bulletin.pdf",
          contentType: "application/pdf",
          disposition,
        }),
      );
      expect(url.origin).toBe(`https://${BUCKET}.s3.ap-southeast-2.amazonaws.com`);
      expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
      expect(url.searchParams.get("response-content-disposition")).toBe(header);
      expect(url.searchParams.get("response-content-type")).toBe("application/pdf");
    },
  );

  // The presigner does not expose the command, so the signed query is what S3 receives.
  it("FU-66 a form attachment's link signs Response-Cache-Control no-store beside the type and disposition", async () => {
    const { store } = setup();
    const url = new URL(
      await store.presignGet({
        key: "files/a",
        expiresSeconds: 300,
        filename: "REF-1.jpg",
        contentType: "image/jpeg",
        disposition: "inline",
        cacheControl: "no-store",
      }),
    );
    expect(url.searchParams.get("response-cache-control")).toBe("no-store");
    expect(url.searchParams.get("response-content-type")).toBe("image/jpeg");
    expect(url.searchParams.get("response-content-disposition")).toBe(
      'inline; filename="REF-1.jpg"',
    );
  });

  it("FU-66 a link given no cache header signs none", async () => {
    const { store } = setup();
    const url = new URL(
      await store.presignGet({
        key: "files/a",
        expiresSeconds: 300,
        filename: "bulletin.pdf",
        contentType: "application/pdf",
        disposition: "attachment",
      }),
    );
    expect(url.searchParams.has("response-cache-control")).toBe(false);
  });
});

describe("failures", () => {
  it("turns an AWS error into files_failed with a class and no key or bucket in the message", async () => {
    const { store, send, logs } = setup();
    send.mockRejectedValue(awsError("AccessDenied", 403));
    const error = (await store.delete(KEY).catch((e: unknown) => e)) as FilesFailed;
    expect(error).toBeInstanceOf(FilesFailed);
    expect(error.message).toBe("files_failed");
    expect(error.errorClass).toBe("AccessDenied");
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify([error.message, error.errorClass, logs])).not.toContain(BUCKET);
    expect(JSON.stringify([error.message, error.errorClass, logs])).not.toContain(KEY);
  });

  it("turns a timeout into files_failed with class timeout", async () => {
    const { store, send } = setup({ deadlineMs: 5 });
    send.mockImplementation(
      (_command: unknown, options?: { abortSignal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          options?.abortSignal?.addEventListener("abort", () => {
            const aborted = new Error("aborted");
            aborted.name = "AbortError";
            reject(aborted);
          });
        }),
    );
    const error = (await store.delete(KEY).catch((e: unknown) => e)) as FilesFailed;
    expect(error).toBeInstanceOf(FilesFailed);
    expect(error.errorClass).toBe("timeout");
    expect(error.message).toBe("files_failed");
  });
});
