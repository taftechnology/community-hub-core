import {
  WEBSITE_ERRORS,
  websiteAddressCheckResponse,
  websiteResponse,
  type WebsiteErrorName,
  type WebsiteResponse,
} from "@community-hub/contracts/website";

import type { Failure, IsCurrent } from "./events-api";
import { accepting, send } from "./records-api";

export type Website = WebsiteResponse;
export type { WebsiteAddressCheckResponse as AddressCheck } from "@community-hub/contracts/website";

export const MAX_LABEL = 63;

const PROBLEMS: Readonly<Record<WebsiteErrorName, string>> = {
  not_set_up: "Websites aren't set up yet.",
  already_exists: "This community already has a website. Refresh the page to see it.",
  published: "This website has been published, so it can't be removed here. Contact support.",
  busy: "The website is still being built. Wait until it is finished.",
  address_taken: "That address is taken.",
  address_invalid:
    "Use 3 to 63 small letters, numbers and single hyphens, for example st-anne-parish.",
  limit_reached: "No more websites can be created right now. Contact support.",
  refused: "The website service refused this. Contact support.",
  unreachable: "The website service can't be reached. Try again soon.",
};

export const MESSAGES = {
  ...PROBLEMS,
  build_failed: "The website couldn't be built.",
  offline: "You seem to be offline. Check your connection and try again.",
  forbidden: "You do not have permission to do that.",
  gone: "There is no website to remove. Refresh the page.",
} as const;

const isWebsiteError = (code: string | null): code is WebsiteErrorName =>
  code !== null && (WEBSITE_ERRORS as readonly string[]).includes(code);

export function failureText(outcome: Failure, fallback: string): string {
  if (outcome.kind === "unavailable") {
    return MESSAGES.offline;
  }
  if (isWebsiteError(outcome.error)) {
    return MESSAGES[outcome.error];
  }
  if (outcome.status === 403) {
    return MESSAGES.forbidden;
  }
  return outcome.status === 404 ? MESSAGES.gone : fallback;
}

const BASE = "/v1/website";

export const getWebsite = (communitySlug: string, isCurrent: IsCurrent) =>
  send(`${BASE}/get`, { communitySlug }, accepting(websiteResponse), isCurrent);

export const checkAddress = (communitySlug: string, label: string, isCurrent: IsCurrent) =>
  send(
    `${BASE}/address/check`,
    { communitySlug, label },
    accepting(websiteAddressCheckResponse),
    isCurrent,
  );

export const createWebsite = (communitySlug: string, label: string, isCurrent: IsCurrent) =>
  send(`${BASE}/create`, { communitySlug, label }, accepting(websiteResponse), isCurrent);

export const removeWebsite = (communitySlug: string, isCurrent: IsCurrent) =>
  send(`${BASE}/remove`, { communitySlug }, accepting(websiteResponse), isCurrent);
