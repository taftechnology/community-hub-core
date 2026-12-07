import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { chromium } from "@playwright/test";

import type { Out } from "./out.js";
import {
  checkAxe,
  checkNoSidewaysScroll,
  contextOptions,
  failureScreenshot,
  openAdminRoot,
} from "./screens.js";

// `pnpm proof selftest`: runs screens.ts in a real Chromium against pages served from this
// process on 127.0.0.1. It touches no staging or production host.

function textPage(address: string, id: string): string {
  return `<!doctype html><html lang="en"><head><title>t</title></head><body style="margin:0;font:20px monospace"><main><h1>Text</h1><p>${address}</p><p>${id}</p></main></body></html>`;
}

// A card form lives in an iframe. Two pages differ only in the address typed into the frame. If a
// masked screenshot covers the whole frame, the two pictures are byte for byte the same.
function framePage(address: string): string {
  const inner = `<!doctype html><body style="margin:0;font:20px monospace"><input value="${address}" style="width:300px"></body>`;
  return `<!doctype html><html lang="en"><head><title>t</title></head><body style="margin:0"><main><h1>Frame</h1><iframe title="form" width="340" height="60" srcdoc="${inner.replaceAll('"', "&quot;")}"></iframe></main></body></html>`;
}

const PAGES: Record<string, string> = {
  "/": `<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Clean</h1><label>Name <input type="text"></label></main></body></html>`,
  "/missing-label": `<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Unlabelled</h1><input type="text"></main></body></html>`,
  // Two pages of the same shape that differ only in an address and a uuid, in a fixed-width font.
  // If a masked screenshot hides that text, the two pictures are byte for byte the same.
  "/text-a": textPage(
    "zzz-aaaa@inbox.staging.example.test",
    "0a1b2c3d-1111-2222-3333-444455556666",
  ),
  "/text-b": textPage(
    "yyy-bbbb@inbox.staging.example.test",
    "9f8e7d6c-9999-8888-7777-666655554444",
  ),
  "/frame-a": framePage("zzz-aaaa@inbox.staging.example.test"),
  "/frame-b": framePage("yyy-bbbb@inbox.staging.example.test"),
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
    const folder = mkdtempSync(join(tmpdir(), "proof-selftest-"));
    let maskHides = false;
    let unmaskedDiffers = false;
    let frameMaskHides = false;
    let frameUnmaskedDiffers = false;
    try {
      const known = { zone: "staging.example.test" };
      const shot = async (name: string, route: string): Promise<Buffer> => {
        await page.goto(`${origin}${route}`);
        await failureScreenshot(page, join(folder, name), known);
        return readFileSync(join(folder, name));
      };
      const maskedA = await shot("a.png", "/text-a");
      const maskedB = await shot("b.png", "/text-b");
      maskHides = maskedA.equals(maskedB);
      await page.goto(`${origin}/text-a`);
      const plainA = await page.screenshot();
      await page.goto(`${origin}/text-b`);
      const plainB = await page.screenshot();
      unmaskedDiffers = !plainA.equals(plainB);
      const frameA = await shot("fa.png", "/frame-a");
      const frameB = await shot("fb.png", "/frame-b");
      frameMaskHides = frameA.equals(frameB);
      await page.goto(`${origin}/frame-a`);
      const plainFrameA = await page.screenshot();
      await page.goto(`${origin}/frame-b`);
      const plainFrameB = await page.screenshot();
      frameUnmaskedDiffers = !plainFrameA.equals(plainFrameB);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    const results = {
      "clean page has no axe violations": clean.count === 0,
      "clean page has no sideways scroll": cleanScroll,
      "missing label is caught": missing.ruleIds.includes("label"),
      "overflow is caught": !overflow,
      "masked screenshot hides an address and a uuid": maskHides,
      "unmasked screenshots of the same pages differ": unmaskedDiffers,
      "masked screenshot hides an address typed inside an iframe": frameMaskHides,
      "unmasked screenshots of the iframe pages differ": frameUnmaskedDiffers,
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
