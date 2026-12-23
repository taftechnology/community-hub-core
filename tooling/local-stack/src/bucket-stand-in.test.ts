import { request as httpRequest } from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { startBucketStandIn, type BucketStandIn } from "./bucket-stand-in.js";

// Synthetic data only: an invented sender and a file name that names no one real.
const KEY = "forms/uploads/sentinel-alpha.pdf";
const CONTENT_TYPE = "application/pdf";
const BYTES = new TextEncoder().encode("%PDF-1.4 sentinel alpha");

let stand: BucketStandIn | undefined;

afterEach(async () => {
  await stand?.close();
  stand = undefined;
});

async function start(): Promise<BucketStandIn> {
  stand = await startBucketStandIn(0);
  return stand;
}

function postForm(
  origin: string,
  fields: Record<string, string>,
  file: { name: string; type: string; bytes: Uint8Array },
): Promise<Response> {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    form.append(name, value);
  }
  form.append("file", new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name);
  return fetch(`${origin}/`, { method: "POST", body: form });
}

describe("the local bucket stand-in", () => {
  it("stores a multipart POST under the policy key where head, copy and readRange find it", async () => {
    const bucket = await start();
    await bucket.store.presignPost({
      key: KEY,
      contentType: CONTENT_TYPE,
      minBytes: 1,
      maxBytes: 64,
      expiresSeconds: 900,
    });

    const response = await postForm(
      bucket.origin,
      { key: KEY, "Content-Type": CONTENT_TYPE },
      { name: "sentinel-alpha.pdf", type: "application/octet-stream", bytes: BYTES },
    );

    expect(response.status).toBe(204);
    const head = await bucket.store.head(KEY);
    expect(head).toEqual(expect.objectContaining({ status: "found", size: BYTES.length }));
    expect(bucket.store.objects.get(KEY)?.contentType).toBe(CONTENT_TYPE);
    const etag = head.status === "found" ? head.etag : "";
    const ranged = await bucket.store.readRange(
      KEY,
      { start: 0, end: BYTES.length - 1 },
      { ifMatchEtag: etag },
    );
    expect(ranged).toEqual({ status: "ok", bytes: BYTES });
    await bucket.store.copy({
      fromKey: KEY,
      toKey: "forms/copies/sentinel-alpha.pdf",
      ifMatchEtag: etag,
    });
    expect((await bucket.store.head("forms/copies/sentinel-alpha.pdf")).status).toBe("found");
  });

  it("refuses a POST whose Content-Type field differs from the policy and stores nothing", async () => {
    const bucket = await start();
    await bucket.store.presignPost({
      key: KEY,
      contentType: CONTENT_TYPE,
      minBytes: 1,
      maxBytes: 64,
      expiresSeconds: 900,
    });

    const response = await postForm(
      bucket.origin,
      { key: KEY, "Content-Type": "image/png" },
      { name: "sentinel-alpha.pdf", type: "image/png", bytes: BYTES },
    );

    expect(response.status).toBe(403);
    expect(bucket.store.objects.has(KEY)).toBe(false);
  });

  it("refuses a body outside the policy's size range and stores nothing", async () => {
    const bucket = await start();
    await bucket.store.presignPost({
      key: KEY,
      contentType: CONTENT_TYPE,
      minBytes: 4,
      maxBytes: 16,
      expiresSeconds: 900,
    });

    const tooLarge = await postForm(
      bucket.origin,
      { key: KEY, "Content-Type": CONTENT_TYPE },
      { name: "sentinel-alpha.pdf", type: CONTENT_TYPE, bytes: new Uint8Array(17) },
    );
    const tooSmall = await postForm(
      bucket.origin,
      { key: KEY, "Content-Type": CONTENT_TYPE },
      { name: "sentinel-alpha.pdf", type: CONTENT_TYPE, bytes: new Uint8Array(3) },
    );

    expect(tooLarge.status).toBe(400);
    expect(tooSmall.status).toBe(400);
    expect(bucket.store.objects.has(KEY)).toBe(false);
  });

  it("answers the CORS preflight for POST from any origin", async () => {
    const bucket = await start();

    const answer = await new Promise<{
      status: number;
      headers: Record<string, string | string[] | undefined>;
    }>((resolve, reject) => {
      const req = httpRequest(
        `${bucket.origin}/`,
        {
          method: "OPTIONS",
          headers: {
            Origin: "https://admin.example.org",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
          },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
        },
      );
      req.on("error", reject);
      req.end();
    });

    expect(answer.status).toBe(204);
    expect(answer.headers["access-control-allow-origin"]).toBe("*");
    expect(String(answer.headers["access-control-allow-methods"])).toContain("POST");
  });

  it("returns the bytes of a presigned GET with the response-* Content-Type, Content-Disposition and Cache-Control", async () => {
    const bucket = await start();
    await bucket.store.put(KEY, BYTES, CONTENT_TYPE);
    const url = await bucket.store.presignGet({
      key: KEY,
      expiresSeconds: 60,
      filename: "sentinel-alpha.pdf",
      contentType: CONTENT_TYPE,
      disposition: "inline",
      cacheControl: "private, max-age=0",
    });

    const response = await fetch(url);

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(CONTENT_TYPE);
    expect(response.headers.get("content-disposition")).toBe(
      'inline; filename="sentinel-alpha.pdf"',
    );
    expect(response.headers.get("cache-control")).toBe("private, max-age=0");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(BYTES);
  });

  it("answers 404 for a key the stand-in does not hold", async () => {
    const bucket = await start();

    const response = await fetch(
      `${bucket.origin}/${encodeURIComponent("forms/uploads/missing.pdf")}`,
    );

    expect(response.status).toBe(404);
  });
});
