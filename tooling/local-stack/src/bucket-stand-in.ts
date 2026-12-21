import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// The files module's in-memory store, reached through the local composition root. This package
// does not depend on `@community-hub/files`; the re-export is for the local stack only.
import { FakeObjectStore } from "@community-hub/api/local-seams";

type PresignPostInput = Parameters<FakeObjectStore["presignPost"]>[0];
type PresignGetInput = Parameters<FakeObjectStore["presignGet"]>[0];

/** Loopback only: the stand-in is for the developer's own browser and never listens elsewhere. */
const LOOPBACK = "127.0.0.1";
const CRLF = Buffer.from("\r\n");
const HEADER_END = Buffer.from("\r\n\r\n");

/**
 * The store the local API writes to. `presignPost` remembers the policy for its key and returns the
 * stand-in's own URL; `presignGet` returns a URL on the stand-in that carries the response-* values.
 */
class StandInStore extends FakeObjectStore {
  readonly policies = new Map<string, PresignPostInput>();
  private readonly originOf: () => string;

  constructor(originOf: () => string) {
    super();
    this.originOf = originOf;
  }

  policyFor(key: string): PresignPostInput | undefined {
    return this.policies.get(key);
  }

  override async presignPost(input: PresignPostInput) {
    const post = await super.presignPost(input);
    this.policies.set(input.key, input);
    return { url: `${this.originOf()}/`, fields: post.fields };
  }

  override async presignGet(input: PresignGetInput): Promise<string> {
    await super.presignGet(input);
    const params = new URLSearchParams({
      "response-content-type": input.contentType,
      "response-content-disposition": `${input.disposition}; filename="${input.filename}"`,
    });
    if (input.cacheControl !== undefined) {
      params.set("response-cache-control", input.cacheControl);
    }
    return `${this.originOf()}/${encodeURIComponent(input.key)}?${params.toString()}`;
  }
}

export type BucketStandIn = {
  /** The store the local API uses; bytes a browser POSTs land here, where head, copy and readRange read them. */
  readonly store: FakeObjectStore;
  /** `http://127.0.0.1:<port>`: the origin of the POST URL and of every presigned GET. */
  readonly origin: string;
  /** Closes the listener and any open connection. Safe to call twice. */
  close(): Promise<void>;
};

type Part = { readonly name: string; readonly content: Buffer };

/** Splits a multipart/form-data body by its boundary. Undefined when the body is not well formed. */
function parseMultipart(body: Buffer, boundary: string): Part[] | undefined {
  const delimiter = Buffer.from(`--${boundary}`);
  const between = Buffer.from(`\r\n--${boundary}`);
  if (!body.subarray(0, delimiter.length).equals(delimiter)) {
    return undefined;
  }
  const parts: Part[] = [];
  let pos = delimiter.length;
  for (;;) {
    const marker = body.subarray(pos, pos + 2);
    if (marker.equals(Buffer.from("--"))) {
      return parts;
    }
    if (!marker.equals(CRLF)) {
      return undefined;
    }
    const headersEnd = body.indexOf(HEADER_END, pos);
    if (headersEnd < 0) {
      return undefined;
    }
    const headers = body.subarray(pos + 2, headersEnd).toString("utf8");
    const contentStart = headersEnd + HEADER_END.length;
    const contentEnd = body.indexOf(between, contentStart);
    if (contentEnd < 0) {
      return undefined;
    }
    const name = /\bname="([^"]*)"/.exec(headers)?.[1];
    if (name === undefined) {
      return undefined;
    }
    parts.push({ name, content: body.subarray(contentStart, contentEnd) });
    pos = contentEnd + between.length;
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function textField(parts: readonly Part[], name: string): string | undefined {
  const part = parts.find((candidate) => candidate.name === name);
  return part === undefined ? undefined : part.content.toString("utf8");
}

function send(res: ServerResponse, status: number): void {
  res.statusCode = status;
  res.end();
}

// As S3 does: a policy condition that fails is 403, a size outside the range is 400.
async function handlePost(
  store: StandInStore,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const type = /^multipart\/form-data;\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(
    req.headers["content-type"] ?? "",
  );
  const boundary = type?.[1] ?? type?.[2];
  if (boundary === undefined) {
    return send(res, 400);
  }
  const parts = parseMultipart(await readBody(req), boundary);
  if (parts === undefined) {
    return send(res, 400);
  }
  const key = textField(parts, "key");
  const contentType = textField(parts, "Content-Type");
  const file = parts.find((candidate) => candidate.name === "file");
  if (key === undefined || contentType === undefined || file === undefined) {
    return send(res, 400);
  }
  const policy = store.policyFor(key);
  if (policy === undefined || contentType !== policy.contentType) {
    return send(res, 403);
  }
  const size = file.content.length;
  if (size < policy.minBytes || size > policy.maxBytes) {
    return send(res, 400);
  }
  store.put(key, new Uint8Array(file.content), policy.contentType);
  return send(res, 204);
}

function handleGet(store: StandInStore, url: URL, res: ServerResponse): void {
  let key: string;
  try {
    key = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return send(res, 400);
  }
  const object = key === "" ? undefined : store.objects.get(key);
  if (object === undefined) {
    return send(res, 404);
  }
  res.setHeader(
    "Content-Type",
    url.searchParams.get("response-content-type") ?? object.contentType,
  );
  const disposition = url.searchParams.get("response-content-disposition");
  if (disposition !== null) {
    res.setHeader("Content-Disposition", disposition);
  }
  const cacheControl = url.searchParams.get("response-cache-control");
  if (cacheControl !== null) {
    res.setHeader("Cache-Control", cacheControl);
  }
  res.statusCode = 200;
  res.setHeader("Content-Length", object.bytes.length);
  res.end(Buffer.from(object.bytes));
}

async function handle(
  store: StandInStore,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  // Any origin may use the stand-in; it holds synthetic local data only.
  res.setHeader("Access-Control-Allow-Origin", "*");
  const url = new URL(req.url ?? "/", `http://${LOOPBACK}`);
  if (req.method === "OPTIONS") {
    res.setHeader("Access-Control-Allow-Methods", "POST");
    res.setHeader("Access-Control-Allow-Headers", "*");
    return send(res, 204);
  }
  if (req.method === "POST" && url.pathname === "/") {
    return handlePost(store, req, res);
  }
  if (req.method === "GET") {
    return handleGet(store, url, res);
  }
  return send(res, 405);
}

/**
 * Starts the bucket stand-in on the loopback interface. `port` 0 picks a free port. The local stack
 * passes its store as the files module's object store, so the presigned POST and GET it hands out
 * point here.
 */
export async function startBucketStandIn(port: number): Promise<BucketStandIn> {
  let origin = "";
  const store = new StandInStore(() => origin);
  const server: Server = createServer((req, res) => {
    handle(store, req, res).catch(() => send(res, 500));
  });
  server.listen(port, LOOPBACK);
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  origin = `http://${LOOPBACK}:${address.port}`;
  return {
    store,
    origin,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
