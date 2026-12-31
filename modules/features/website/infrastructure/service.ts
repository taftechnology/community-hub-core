import type { AppTransaction } from "@community-hub/db";

import type { WebsiteProvider } from "../domain/provider.js";
import {
  claimCheck,
  deleteWebsite,
  findWebsite,
  saveState,
  type WebsiteRecord,
  type WebsiteScope,
} from "./websites.js";

/** The provider is asked about one website no more often than this. */
export const CHECK_EVERY_MS = 3_000;

export interface WebsiteServiceDeps {
  /** One short transaction in the community. Never held open while the provider is asked. */
  readonly transact: <T>(
    scope: WebsiteScope,
    work: (tx: AppTransaction) => Promise<T>,
  ) => Promise<T>;
  readonly provider: WebsiteProvider;
  readonly now: () => Date;
  /** The provider gave no answer to rely on. */
  readonly onUnread: (errorCode: string) => void;
}

export interface WebsiteService {
  /** What is known. Null when the community has no website. */
  read(scope: WebsiteScope): Promise<WebsiteRecord | null>;
  /** The timer's work: asks the provider and keeps the answer. */
  refresh(scope: WebsiteScope): Promise<void>;
}

export function createWebsiteService(deps: WebsiteServiceDeps): WebsiteService {
  const { provider, transact, now } = deps;
  return {
    read: (scope) => transact(scope, (tx) => findWebsite(tx, scope)),

    async refresh(scope) {
      const at = now();
      const claimed = await transact(scope, (tx) =>
        claimCheck(tx, scope, { before: new Date(at.getTime() - CHECK_EVERY_MS), now: at }),
      );
      if (claimed === null) {
        return;
      }
      const { siteId } = claimed;
      const answer = await provider.read({ communityId: scope.communityId, siteId });
      if (!answer.ok) {
        deps.onUnread(answer.errorCode);
        return;
      }
      const site = answer.value;
      await transact(scope, (tx) =>
        site === null
          ? deleteWebsite(tx, scope, siteId)
          : saveState(tx, scope, siteId, { site, now: now() }),
      );
    },
  };
}
