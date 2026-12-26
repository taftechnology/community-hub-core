import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fileFor, serveStatic, type StaticServer } from "./static-server.js";

let root: string;
let outside: string;
let server: StaticServer;

beforeAll(async () => {
  const base = mkdtempSync(join(tmpdir(), "ch-static-test-"));
  root = join(base, "site");
  outside = join(base, "outside.txt");
  mkdirSync(join(root, "assets"), { recursive: true });
  writeFileSync(join(root, "index.html"), "<p>index</p>");
  writeFileSync(join(root, "assets", "app.js"), "export {};");
  writeFileSync(outside, "not for the browser");
  server = await serveStatic(root);
});

afterAll(async () => {
  await server.close();
  rmSync(join(root, ".."), { recursive: true, force: true });
});

describe("the rehearsal's static server", () => {
  it("listens on loopback only", () => {
    expect(server.address).toBe("127.0.0.1");
    expect(server.url.startsWith("http://127.0.0.1:")).toBe(true);
  });

  it("serves a file with its type", async () => {
    const res = await fetch(`${server.url}/assets/app.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(await res.text()).toBe("export {};");
  });

  it("falls back to index.html for a route that is not a file", async () => {
    const res = await fetch(`${server.url}/people/contacts`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<p>index</p>");
  });

  it.each([
    "/",
    "/contacts",
    "/contacts/",
    "/settings/users",
    "/sign-in",
    "/contacts?billing=ok",
    "/v1.2/contacts",
    "/a.b/",
  ])("answers index.html for the page path %s, as the CDN's rewrite does", async (path) => {
    const res = await fetch(`${server.url}${path}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<p>index</p>");
  });

  it.each([
    "/assets/missing.js",
    "/assets/missing",
    "/assets/",
    "/missing.svg",
    "/file%2Ejs",
    "/file%2eJS",
  ])("answers 404, never index.html, for the missing file %s", async (path) => {
    const res = await fetch(`${server.url}${path}`);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toBe("<p>index</p>");
  });

  it("serves index.html by its own name", async () => {
    const res = await fetch(`${server.url}/index.html`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("<p>index</p>");
  });

  it("listens on loopback", () => {
    expect(server.url.startsWith("http://127.0.0.1:")).toBe(true);
  });

  // Staging's admin refuses inline styles. Without the same header here a rehearsal cannot see it.
  it.each(["/", "/contacts", "/assets/app.js", "/assets/missing.js"])(
    "sends the hosted admin's content security policy with %s",
    async (path) => {
      const res = await fetch(`${server.url}${path}`);
      const policy = res.headers.get("content-security-policy") ?? "";
      expect(policy.split("; ")).toContain("style-src 'self'");
      expect(policy.split("; ")).toContain("script-src 'self'");
      expect(policy).not.toContain("unsafe-");
    },
  );

  it("never names a file outside the folder", () => {
    expect(fileFor(root, "/../outside.txt")).toBeUndefined();
    expect(fileFor(root, "/%2e%2e/outside.txt")).toBeUndefined();
    expect(fileFor(root, "/assets/../../outside.txt")).toBeUndefined();
    expect(fileFor(root, "/a%00b")).toBeUndefined();
  });

  it("never answers a traversal attempt with the outside file", async () => {
    const res = await fetch(`${server.url}/%2e%2e/outside.txt`);
    expect(await res.text()).not.toBe("not for the browser");
  });
});
