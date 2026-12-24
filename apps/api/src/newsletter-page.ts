// The confirmation page of a newsletter link (spec 2026-12-23-announcement-email, "Confirming"),
// in the style, headers and content policy of the unsubscribe page. Fixed words and the
// community's escaped name: no script, and nothing about who signed up.

import { newsletterConsent } from "@community-hub/communications";

import { publicPage } from "./unsubscribe-page.js";

export type NewsletterPage =
  | { readonly kind: "live" | "done" | "already" | "unlinked"; readonly community: string }
  | { readonly kind: "expired" | "failed" };

// No action: the form posts to the page's own address, so the token is never written into it.
const FORM = `<form method="post">\n<button type="submit">Confirm</button>\n</form>\n`;

function words(page: NewsletterPage): { heading: string; lines: string[]; form?: string } {
  switch (page.kind) {
    case "live":
      return {
        heading: "Confirm your email",
        lines: [newsletterConsent(page.community), "Press Confirm if you agree."],
        form: FORM,
      };
    case "done":
      return {
        heading: "You're confirmed",
        lines: [`${page.community} will email you its news.`],
      };
    case "already":
      return {
        heading: "Already confirmed",
        lines: [`You've already used this link for ${page.community}. Nothing has changed.`],
      };
    case "unlinked":
      return {
        heading: "We couldn't add you",
        lines: [`We couldn't add you. Please contact ${page.community}.`],
      };
    case "expired":
      return {
        heading: "This link has expired",
        lines: ["To get news by email, sign up again on the website."],
      };
    case "failed":
      return {
        heading: "Something went wrong",
        lines: ["We couldn't confirm your email. Please try again."],
      };
  }
}

const STATUS = {
  live: 200,
  done: 200,
  already: 200,
  unlinked: 200,
  expired: 404,
  failed: 500,
} as const;

export function newsletterResponse(page: NewsletterPage): Response {
  return publicPage({ ...words(page), status: STATUS[page.kind] });
}
