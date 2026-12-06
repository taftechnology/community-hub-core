import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { chromium } from "@playwright/test";

import type { Out } from "./out.js";
import { checkAxe, checkNoSidewaysScroll, contextOptions, openAdminRoot } from "./screens.js";

// `pnpm proof selftest`: runs screens.ts in a real Chromium against pages served from this
// process on 127.0.0.1. It touches no staging or production host.

const PAGES: Record<string, string> = {
  "/": `<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Clean</h1><label>Name <input type="text"></label></main></body></html>`,
  "/missing-label": `<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Unlabelled</h1><input type="text"></main></body></html>`,
  "/overflow": `<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Wide</h1><div style="width:2000px">wide</div></main></body></html>`,
};

export async function selftest(out: Out): Promise<boolean> {
  const server = createServer((request, response) => {
    const body = PAGES[request.url ?? "/"] ?? PAGES["/"];
    response.setHeader("content-type", "text/html");
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browser = await chromium.launch();
  try {
    const context = await browser.newContext(contextOptions("dark"));
    const page = await context.newPage();
    await openAdminRoot(page, origin);
    const clean = await checkAxe(page);
    const cleanScroll = await checkNoSidewaysScroll(page);
    await page.goto(`${origin}/missing-label`);
    const missing = await checkAxe(page);
    await page.goto(`${origin}/overflow`);
    const overflow = await checkNoSidewaysScroll(page);
    const results = {
      "clean page has no axe violations": clean.count === 0,
      "clean page has no sideways scroll": cleanScroll,
      "missing label is caught": missing.ruleIds.includes("label"),
      "overflow is caught": !overflow,
    };
    for (const [name, ok] of Object.entries(results)) {
      out.log(`selftest: ${name}: ${ok ? "ok" : "FAILED"}`);
    }
    return Object.values(results).every(Boolean);
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
