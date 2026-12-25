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
}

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
  await page.goto(home);

  return {
    origin,
    async post(url, body, headers = {}) {
      if (unanswered > 0) {
        throw new Error("the harness did not answer a request to the parish website's name");
      }
      if (page.url() !== home) {
        throw new Error("the page is not on the parish website any more");
      }
      assertInRun(ctx, url);
      return page.evaluate(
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
    },
  };
}
