import type { Page } from "@playwright/test";

import type { JourneyContext } from "../../src/journey.js";
import { OutsideTheZone } from "./member.js";

// A parish's own website, as far as the product can tell: a page at a name in the run's zone,
// answered by the harness through Playwright's routing and never by the internet. A post made from
// it goes through the browser's own access rules, as a real website's form does.

/**
 * `parish-website` is the one a journey saves as the parish's website address. `unsaved-website`
 * is never saved, so the product's refusal of another website can be seen.
 */
export type WebsiteName = "parish-website" | "unsaved-website";

const NAMES: readonly WebsiteName[] = ["parish-website", "unsaved-website"];

// The empty icon stops the browser asking for /favicon.ico, which nothing here answers.
const HTML =
  '<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,">' +
  "<title>Parish website</title></head><body><h1>Parish website</h1></body></html>";

export type WebsiteAnswer =
  /** The browser would not hand the page an answer: its access rules, or no connection. */
  { blocked: true } | { blocked: false; status: number; body: unknown };

export interface Website {
  readonly origin: string;
  /** A JSON post from the page, to the API or a parish address. */
  post(url: string, body: unknown, headers?: Record<string, string>): Promise<WebsiteAnswer>;
  /** A read from the page, as the parish website's own scripts make it. */
  get(url: string): Promise<WebsiteAnswer>;
  /**
   * Sends one file from the page to the upload address the API has just handed this page. That
   * address is outside the run's zone, so it is allowed only exactly as handed out, and once.
   */
  upload(target: UploadTarget, file: UploadFile): Promise<WebsiteAnswer>;
}

/** The `post` part of the public upload answer: a presigned POST. */
export interface UploadTarget {
  url: string;
  fields: Record<string, string>;
}

export interface UploadFile {
  name: string;
  type: string;
  bytes: Uint8Array;
}

const UPLOADS_PATH = "/v1/public/forms/uploads";

export function websiteOrigin(ctx: JourneyContext, name: WebsiteName = "parish-website"): string {
  return `https://${name}.${ctx.zone}`;
}

/** The API's own origin, or a name under the run's zone, over https. */
function assertInRun(ctx: JourneyContext, raw: string): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OutsideTheZone();
  }
  const inZone =
    url.protocol === "https:" && url.port === "" && url.hostname.endsWith(`.${ctx.zone}`);
  if (url.origin !== ctx.target.apiOrigin(ctx.zone) && !inZone) {
    throw new OutsideTheZone();
  }
}

/** The address a successful answer of the public upload route hands out, if `url` is that route. */
function handedOutBy(ctx: JourneyContext, url: string, answer: WebsiteAnswer): string | undefined {
  if (url !== `${ctx.target.apiOrigin(ctx.zone)}${UPLOADS_PATH}`) {
    return undefined;
  }
  if (answer.blocked || answer.status !== 200) {
    return undefined;
  }
  const to = (answer.body as { post?: { url?: unknown } } | undefined)?.post?.url;
  return typeof to === "string" ? to : undefined;
}

/** A file only ever goes over https, or, in a rehearsal, to the bucket stand-in on loopback. */
function isUploadAddress(ctx: JourneyContext, raw: string): boolean {
  return (
    raw.startsWith("https://") ||
    (ctx.target.name === "local" && raw.startsWith("http://127.0.0.1:"))
  );
}

/**
 * Opens the website page. A request to its name that the harness does not answer is stopped,
 * counted in the journey's checks (which fails the run) and refuses every later post.
 */
export async function openWebsite(
  page: Page,
  ctx: JourneyContext,
  origin: string = websiteOrigin(ctx),
): Promise<Website> {
  if (!NAMES.some((name) => origin === websiteOrigin(ctx, name))) {
    throw new OutsideTheZone();
  }
  const host = new URL(origin).hostname;
  const home = `${origin}/`;
  let unanswered = 0;
  await page.route(
    (url) => url.hostname === host,
    async (route) => {
      const request = route.request();
      if (request.method() === "GET" && request.url() === home) {
        await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: HTML });
        return;
      }
      unanswered += 1;
      ctx.checks["website-unanswered"] = (ctx.checks["website-unanswered"] ?? 0) + 1;
      await route.abort();
    },
  );
  if (ctx.target.name === "local") {
    // The rehearsal's bucket stand-in listens on loopback, which the browser does not let a page
    // it takes for public reach without this.
    await page.context().grantPermissions(["local-network-access"], { origin });
  }
  await page.goto(home);

  let handedOut: string | undefined;
  /** The page must still be this website's, with nothing on its name left unanswered. */
  function assertOnSite(): void {
    if (unanswered > 0) {
      throw new Error("the harness did not answer a request to the parish website's name");
    }
    if (page.url() !== home) {
      throw new Error("the page is not on the parish website any more");
    }
  }

  return {
    origin,
    async post(url, body, headers = {}) {
      assertOnSite();
      assertInRun(ctx, url);
      handedOut = undefined;
      const answer = await page.evaluate(
        async (input): Promise<WebsiteAnswer> => {
          let response: Response;
          try {
            response = await fetch(input.url, {
              method: "POST",
              headers: input.headers,
              body: input.body,
              redirect: "error",
              credentials: "omit",
            });
          } catch {
            return { blocked: true };
          }
          let answer: unknown;
          try {
            answer = await response.json();
          } catch {
            answer = undefined;
          }
          return { blocked: false, status: response.status, body: answer };
        },
        {
          url,
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        },
      );
      handedOut = handedOutBy(ctx, url, answer);
      return answer;
    },
    async get(url) {
      assertOnSite();
      assertInRun(ctx, url);
      return page.evaluate(async (address): Promise<WebsiteAnswer> => {
        let response: Response;
        try {
          response = await fetch(address, {
            method: "GET",
            redirect: "error",
            credentials: "omit",
          });
        } catch {
          return { blocked: true };
        }
        let answer: unknown;
        try {
          answer = await response.json();
        } catch {
          answer = undefined;
        }
        return { blocked: false, status: response.status, body: answer };
      }, url);
    },
    async upload(target, file) {
      assertOnSite();
      if (target.url !== handedOut || !isUploadAddress(ctx, target.url)) {
        throw new OutsideTheZone();
      }
      handedOut = undefined;
      return page.evaluate(
        async (input): Promise<WebsiteAnswer> => {
          const form = new FormData();
          for (const [name, value] of Object.entries(input.fields)) {
            form.append(name, value);
          }
          // The file is the last part: a presigned POST ignores what follows it.
          form.append(
            "file",
            new Blob([new Uint8Array(input.bytes)], { type: input.type }),
            input.name,
          );
          try {
            const response = await fetch(input.url, {
              method: "POST",
              body: form,
              redirect: "error",
              credentials: "omit",
            });
            return { blocked: false, status: response.status, body: undefined };
          } catch {
            return { blocked: true };
          }
        },
        {
          url: target.url,
          fields: target.fields,
          name: file.name,
          type: file.type,
          bytes: [...file.bytes],
        },
      );
    },
  };
}
