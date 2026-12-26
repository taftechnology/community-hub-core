import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, resolve, sep } from "node:path";

import { adminContentSecurityPolicy } from "./admin-csp.js";

// A small static server for the rehearsal's admin build. It serves one folder on 127.0.0.1 and
// follows the same four rules as the hosted admin's CloudFront function
// (infra/modules/aws-admin-static/spa-rewrite.js), so the rehearsal mirrors staging: a page path
// answers index.html, and a missing file (an asset, or any name with a dot) answers 404. The rules
// are written out here, not imported, because that file is a CloudFront script with no modules.
// Every answer carries the hosted admin's content security policy, so a page that staging would
// refuse (an inline style, say) logs the same console error in a rehearsal.
// The server has no dependency and never serves anything outside the folder.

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

/**
 * The path the hosted admin looks up for a request, by the CloudFront function's rules, applied to
 * the path as sent (not decoded) and in order: `/` is `index.html` (the distribution's default root
 * object); a path under `/assets/` is looked up as it is; a last segment holding `.` or `%2e` in
 * any letter case is looked up as it is; anything else is `/index.html`. The query is ignored.
 */
export function lookupPath(rawUrl: string): string {
  const uri = rawUrl.split("?")[0] ?? "";
  if (uri === "/") {
    return "/index.html";
  }
  if (uri.startsWith("/assets/")) {
    return uri;
  }
  const last = uri.slice(uri.lastIndexOf("/") + 1);
  if (last.includes(".") || last.toLowerCase().includes("%2e")) {
    return uri;
  }
  return "/index.html";
}

export async function serveStatic(root: string): Promise<StaticServer> {
  const policy = adminContentSecurityPolicy();
  const server: Server = createServer((req, res) => {
    res.setHeader("content-security-policy", policy);
    const file = fileFor(root, lookupPath(req.url ?? "/"));
    if (file === undefined) {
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
