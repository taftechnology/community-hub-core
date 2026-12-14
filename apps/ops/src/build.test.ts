// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(appRoot, "dist");

function listFiles(dir: string, base = ""): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const result: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      result.push(...listFiles(path.join(dir, entry.name), rel));
    } else if (entry.isFile()) {
      result.push(rel);
    }
  }
  return result;
}

describe("ops build", () => {
  beforeAll(() => {
    execFileSync("pnpm", ["exec", "vite", "build"], {
      cwd: appRoot,
      stdio: "pipe",
      env: {
        ...process.env,
        CI: "1",
        // Vitest sets NODE_ENV to "test", which would bundle React's development build. The size
        // limit below is for the production build the console ships.
        NODE_ENV: "production",
      },
    });
  }, 120000);

  it("builds index.html, one hashed JS, one hashed CSS and hashed woff2 fonts, with no inline code", () => {
    const files = listFiles(dist);
    expect(files).toContain("index.html");

    const assetRegex = /^assets\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{6,}\.(js|css)$/;
    const fontRegex = /^assets\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{6,}\.woff2$/;
    const jsFiles = files.filter((f) => f.endsWith(".js") && assetRegex.test(f));
    const cssFiles = files.filter((f) => f.endsWith(".css") && assetRegex.test(f));
    const fontFiles = files.filter((f) => fontRegex.test(f));

    expect(jsFiles).toHaveLength(1);
    expect(cssFiles).toHaveLength(1);
    expect(fontFiles.length).toBeGreaterThan(0);
    expect(files).toHaveLength(1 + jsFiles.length + cssFiles.length + fontFiles.length);

    let totalBytes = 0;
    for (const f of files) {
      const stat = fs.statSync(path.join(dist, f));
      totalBytes += stat.size;
    }
    expect(totalBytes).toBeLessThan(1024 * 1024);

    const html = fs.readFileSync(path.join(dist, "index.html"), "utf8");
    const scripts = [...html.matchAll(/<script\b([^>]*)>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const match of scripts) {
      const attrs = match[1] ?? "";
      const srcMatch = /(?:^|\s)src="([^"]*)"/.exec(attrs);
      expect(srcMatch?.[1], attrs).toBeTruthy();
      expect(srcMatch?.[1]).not.toContain("://");
    }

    expect(html).not.toMatch(/<style[\s>]/i);
    expect(html).not.toMatch(/\sstyle="/i);
    expect(html).not.toContain("data:");

    // The CSS may point only at the same-origin font files the build emitted. A `data:` or an
    // absolute address stays forbidden.
    const cssContent = fs.readFileSync(path.join(dist, cssFiles[0]!), "utf8");
    expect(cssContent).not.toContain("data:");
    const urls = [...cssContent.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1] ?? "");
    expect(urls.length).toBeGreaterThan(0);
    for (const raw of urls) {
      expect(raw).not.toContain("://");
      expect(raw).not.toContain("data:");
      const target = raw.replace(/^["']|["']$/g, "");
      expect(target, raw).toMatch(/^\/assets\/[A-Za-z0-9_-]+-[A-Za-z0-9_-]{6,}\.woff2$/);
      expect(files, raw).toContain(target.slice(1));
    }
  });

  it("loadOpsStatic registers every built file", async () => {
    type StaticRoute = {
      pattern: string;
      billing?: string | undefined;
      handle: (
        req?: Request,
        ctx?: { billing?: string | undefined; pattern: string },
      ) => Response | Promise<Response>;
    };
    const opsStaticPath = path.resolve(appRoot, "../api/src/ops-static.ts");
    const { loadOpsStatic } = (await import(pathToFileURL(opsStaticPath).href)) as {
      loadOpsStatic: (dir: string) => StaticRoute[];
    };

    const files = listFiles(dist);
    const routes = loadOpsStatic(dist);

    const routePatterns = routes.map((r) => r.pattern).sort();
    const expectedPatterns = [
      "/",
      ...files.filter((f) => f !== "index.html").map((f) => "/" + f),
    ].sort();

    expect(routePatterns).toEqual(expectedPatterns);

    const expectedContentTypes: Record<string, string> = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".woff2": "font/woff2",
    };

    for (const route of routes) {
      const res = await route.handle(new Request("https://ops.example.test" + route.pattern), {
        billing: route.billing,
        pattern: route.pattern,
      });
      const ext = route.pattern === "/" ? ".html" : path.extname(route.pattern);
      expect(res.headers.get("content-type")).toBe(expectedContentTypes[ext]);
    }
  });
});
