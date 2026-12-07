import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, resolve, sep } from "node:path";

// A small static server for the rehearsal's admin build. It serves one folder on 127.0.0.1 and
// falls back to index.html for any path that is not a file, as the admin's single-page routing
// needs. It has no dependency and never serves anything outside the folder.

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8",
};

export interface StaticServer {
  /** `http://127.0.0.1:<port>`. */
  url: string;
  /** The address the server is bound to, as the operating system reports it. */
  address: string;
  close(): Promise<void>;
}

/** The file a request path names inside the folder, or undefined if it escapes or is no file. */
export function fileFor(root: string, urlPath: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath.split("?")[0] ?? "");
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) {
    return undefined;
  }
  const base = resolve(root);
  const candidate = resolve(join(base, normalize(`.${sep}${decoded}`)));
  if (candidate !== base && !candidate.startsWith(`${base}${sep}`)) {
    return undefined;
  }
  return existsSync(candidate) && statSync(candidate).isFile() ? candidate : undefined;
}

export async function serveStatic(root: string): Promise<StaticServer> {
  const index = join(resolve(root), "index.html");
  const server: Server = createServer((req, res) => {
    const target = fileFor(root, req.url ?? "/");
    const escaped =
      target === undefined && /(^|[/\\])\.\.([/\\]|$)/.test(decodeURIComponentSafe(req.url ?? "/"));
    if (escaped) {
      res.writeHead(404).end();
      return;
    }
    const file = target ?? index;
    if (!existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      // As the CDN serves a build: hashed assets for good, the page itself always checked again.
      "cache-control": file.includes(`${sep}assets${sep}`)
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((resolveListening, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListening());
  });
  const bound = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${bound.port}`,
    address: bound.address,
    close: () =>
      new Promise<void>((resolveClosed) => {
        server.close(() => resolveClosed());
        server.closeAllConnections();
      }),
  };
}

function decodeURIComponentSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
