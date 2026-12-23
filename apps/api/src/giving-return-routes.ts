// The two pages Stripe sends an app donor back to (spec 2026-12-22-app-giving, "Coming back"). They
// are on the API hostname only, because GivingJar accepts return addresses on an exact list of
// origins. Neither decides that a gift is paid: only Stripe's signed webhook does.

import { randomBytes } from "node:crypto";

import { givingCheckoutSessionId } from "@community-hub/contracts/giving";
import { getRequestContext } from "@community-hub/kernel";

import {
  presentedHostname,
  PUBLIC_GIVING_APP_CANCELLED,
  PUBLIC_GIVING_APP_DONE,
  type GateRoute,
} from "./gate.js";
import { resolveGivingCommunity } from "./giving-checkout.js";
import type { GivingCheckoutDeps } from "./giving-checkout-routes.js";
import { escapeHtml } from "./html.js";

/** The app's own address. Fixed: nothing in a request changes it. */
export const APP_GIVE_SUCCESS = "parishhub://give?status=success";
export const APP_GIVE_FAILED = "parishhub://give?status=failed";

/** The done page's path. The checkout adds `?session_id={CHECKOUT_SESSION_ID}`. */
export function givingDonePath(communityId: string): string {
  return PUBLIC_GIVING_APP_DONE.replace("{community}", communityId);
}

export function givingCancelledPath(communityId: string): string {
  return PUBLIC_GIVING_APP_CANCELLED.replace("{community}", communityId);
}

export type GivingReturnDeps = Pick<
  GivingCheckoutDeps,
  "checkout" | "now" | "guardLog" | "ports" | "apiHostname" | "log"
>;

type Page = {
  readonly heading: string;
  /** Plain text, one paragraph each. It is escaped here. */
  readonly lines: readonly string[];
  /** The way back into the app, on a page that has one. */
  readonly app?: {
    readonly link: string;
    /** True to move to the app without a tap. The button is there either way. */
    readonly open: boolean;
  };
};

// No link to the app: the app answers `failed` with "Try again", and a donor who had paid could pay
// twice.
const UNCONFIRMED: Page = {
  heading: "Gift not confirmed",
  lines: [
    "We couldn't confirm this gift. If you paid, your receipt will arrive by email.",
    "Close this page to go back to the app.",
  ],
};

const CANCELLED: Page = {
  heading: "Your gift was not made",
  lines: [],
  app: { link: APP_GIVE_FAILED, open: true },
};

const STYLE = `:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;font:16px/1.5 system-ui,sans-serif;background:#fff;color:#1a1a1a;text-align:center;overflow-wrap:anywhere}
main{width:100%;max-width:400px}
h1{font-size:1.5rem;line-height:1.3;margin:0 0 16px}
p{margin:0 0 8px}
a{display:flex;align-items:center;justify-content:center;min-height:48px;margin-top:24px;padding:8px 16px;border-radius:8px;background:#1d4ed8;color:#fff;font-weight:600;text-decoration:none}
a:focus-visible{outline:3px solid #1a1a1a;outline-offset:3px}
@media (prefers-color-scheme:dark){body{background:#111;color:#f2f2f2}a{background:#93c5fd;color:#111}a:focus-visible{outline-color:#f2f2f2}}`;

function returnPolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");
}

function returnPage(page: Page, nonce: string): string {
  const heading = escapeHtml(page.heading);
  const lines = page.lines.map((line) => `<p>${escapeHtml(line)}</p>\n`).join("");
  const button = page.app ? `<a href="${page.app.link}">Return to the app</a>\n` : "";
  const script = page.app?.open
    ? `<script nonce="${nonce}">location.href="${page.app.link}";</script>\n`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
<h1>${heading}</h1>
${lines}${button}</main>
${script}</body>
</html>
`;
}

function answerWith(page: Page, status = 200): Response {
  const nonce = randomBytes(16).toString("base64");
  return new Response(returnPage(page, nonce), {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "content-security-policy": returnPolicy(nonce),
    },
  });
}

function notFound(): Response {
  return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
}

const dollars = new Intl.NumberFormat("en-AU", { style: "currency", currency: "AUD" });

export function givingReturnRoutes(deps: GivingReturnDeps): GateRoute[] {
  const host = deps.apiHostname.toLowerCase();

  function route(
    pattern: string,
    // Shown when there is no gift to speak of: with 404 without giving, 500 on an error.
    fallback: Page,
    pageFor: (
      found: NonNullable<Awaited<ReturnType<typeof resolveGivingCommunity>>>,
      url: URL,
    ) => Promise<Page>,
  ): GateRoute {
    const handle = async (request: Request): Promise<Response> => {
      if (presentedHostname(request) !== host) {
        return notFound();
      }
      const url = new URL(request.url);
      const communityId = url.pathname.slice(pattern.indexOf("{")).toLowerCase();
      try {
        const found = await resolveGivingCommunity(deps, communityId);
        return found === null ? answerWith(fallback, 404) : answerWith(await pageFor(found, url));
      } catch {
        // A page the donor can leave, and never one that reports success.
        return answerWith(fallback, 500);
      }
    };
    return {
      method: "GET",
      pattern,
      surface: "tenant",
      billing: "exempt",
      handle: async (request) => {
        const response = await handle(request);
        // The pattern, never the path or the query: a session id and a community id stay out of logs.
        deps.log("request", {
          path: pattern,
          status: response.status,
          requestId: getRequestContext().requestId,
        });
        return response;
      },
    };
  }

  return [
    route(PUBLIC_GIVING_APP_DONE, UNCONFIRMED, async ({ scope }, url) => {
      const session = givingCheckoutSessionId.safeParse(url.searchParams.get("session_id"));
      if (!session.success) {
        return UNCONFIRMED;
      }
      const gift = await deps.checkout("app", (sql) =>
        deps.ports(sql).payments.readBySession(scope, session.data),
      );
      if (gift === null || gift.status === "failed") {
        return UNCONFIRMED;
      }
      const amount = dollars.format(gift.amountCents / 100);
      return {
        heading: "Thank you for your gift",
        lines: gift.campaignTitle ? [amount, gift.campaignTitle] : [amount],
        app: { link: APP_GIVE_SUCCESS, open: true },
      };
    }),
    route(PUBLIC_GIVING_APP_CANCELLED, CANCELLED, async () => CANCELLED),
  ];
}
