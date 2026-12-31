import { websiteResponse, type WebsiteResponse } from "@community-hub/contracts/website";

import type { Failure, IsCurrent } from "./events-api";
import { accepting, send } from "./records-api";

export type Website = WebsiteResponse;

export function failureText(outcome: Failure): string {
  if (outcome.kind === "unavailable") {
    return "You seem to be offline. Check your connection and try again.";
  }
  return outcome.status === 403
    ? "You do not have permission to do that."
    : "The website could not be loaded.";
}

export const getWebsite = (communitySlug: string, isCurrent: IsCurrent) =>
  send("/v1/website/get", { communitySlug }, accepting(websiteResponse), isCurrent);
