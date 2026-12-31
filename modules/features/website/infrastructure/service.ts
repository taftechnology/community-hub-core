import { appendAuditEvent, type AppTransaction } from "@community-hub/db";

import type {
  ListedSite,
  ProviderRefusal,
  ProviderState,
  WebsiteProvider,
} from "../domain/provider.js";
import {
  claimCheck,
  deleteWebsite,
  findWebsite,
  insertWebsite,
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

/** `unavailable`: no answer to rely on, so the change may have been made. */
export type WebsiteChangeError =
  ProviderRefusal | "has_website" | "changed" | "site_held" | "unavailable";

export type WebsiteChange<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: WebsiteChangeError };

/** A change by an operator of the Community Hub team, in one community. */
export interface OperatorSite {
  readonly siteId: string;
  readonly operatorUserId: string;
}

export interface WebsiteService {
  /** What is known. Null when the community has no website. */
  read(scope: WebsiteScope): Promise<WebsiteRecord | null>;
  /** The timer's work: asks the provider and keeps the answer. */
  refresh(scope: WebsiteScope): Promise<void>;
  /**
   * The websites a community can be given. `website` is the one it has already: a change whose answer
   * got lost shows up here, and is kept.
   */
  available(
    scope: WebsiteScope,
    operatorUserId: string,
  ): Promise<
    WebsiteChange<{ readonly website: WebsiteRecord | null; readonly sites: readonly ListedSite[] }>
  >;
  /** Gives a website to a community that has none. Safe to repeat. */
  assign(
    scope: WebsiteScope,
    input: OperatorSite & { readonly label: string },
  ): Promise<WebsiteChange<WebsiteRecord>>;
  /** Takes the website back from the community. Safe to repeat. */
  unassign(scope: WebsiteScope, input: OperatorSite): Promise<WebsiteChange<null>>;
}

export function createWebsiteService(deps: WebsiteServiceDeps): WebsiteService {
  const { provider, transact, now } = deps;

  const failed = (answer: { errorCode: string; refusal?: ProviderRefusal }) => {
    deps.onUnread(answer.errorCode);
    return { ok: false as const, error: answer.refusal ?? ("unavailable" as const) };
  };

  // The organisation's own record of what our team did.
  const audit = (
    tx: AppTransaction,
    scope: WebsiteScope,
    operatorUserId: string,
    action: "website.site.assigned" | "website.site.unassigned",
  ) =>
    appendAuditEvent(tx, {
      actorKind: "support",
      actorId: operatorUserId,
      action,
      purpose: action,
      targetIds: [scope.communityId],
    });

  const keep = (scope: WebsiteScope, input: OperatorSite, site: ProviderState) =>
    transact(scope, async (tx) => {
      const saved = await insertWebsite(tx, scope, input.siteId, { site, now: now() });
      if (saved !== null) {
        await audit(tx, scope, input.operatorUserId, "website.site.assigned");
      }
      return saved;
    });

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

    async available(scope, operatorUserId) {
      const listed = await provider.list({ communityId: scope.communityId });
      if (!listed.ok) {
        return failed(listed);
      }
      let website = await transact(scope, (tx) => findWebsite(tx, scope));
      const own = listed.value.find((site) => site.communityId === scope.communityId);
      if (website === null && own !== undefined) {
        const { siteId } = own;
        const answer = await provider.read({ communityId: scope.communityId, siteId });
        if (!answer.ok) {
          return failed(answer);
        }
        if (answer.value !== null) {
          website = await keep(scope, { siteId, operatorUserId }, answer.value);
        }
      }
      const sites = listed.value.filter((site) => site.communityId === null);
      return { ok: true, value: { website, sites } };
    },

    async assign(scope, { siteId, label, operatorUserId }) {
      const { communityId } = scope;
      const current = await transact(scope, (tx) => findWebsite(tx, scope));
      if (current !== null) {
        return current.siteId === siteId
          ? { ok: true, value: current }
          : { ok: false, error: "has_website" };
      }
      const answer = await provider.assign({ communityId, siteId, label });
      if (!answer.ok) {
        return failed(answer);
      }
      const saved = await keep(scope, { siteId, operatorUserId }, answer.value);
      if (saved !== null) {
        return { ok: true, value: saved };
      }
      const other = await transact(scope, (tx) => findWebsite(tx, scope));
      if (other?.siteId === siteId) {
        return { ok: true, value: other };
      }
      // It can't be kept here, so the community must not keep it at the provider either.
      const undone = await provider.unassign({ communityId, siteId });
      if (!undone.ok) {
        deps.onUnread(undone.errorCode);
      }
      return { ok: false, error: other === null ? "site_held" : "has_website" };
    },

    async unassign(scope, { siteId, operatorUserId }) {
      const current = await transact(scope, (tx) => findWebsite(tx, scope));
      if (current === null) {
        return { ok: true, value: null };
      }
      if (current.siteId !== siteId) {
        return { ok: false, error: "changed" };
      }
      const answer = await provider.unassign({ communityId: scope.communityId, siteId });
      if (!answer.ok) {
        return failed(answer);
      }
      await transact(scope, async (tx) => {
        await deleteWebsite(tx, scope, siteId);
        await audit(tx, scope, operatorUserId, "website.site.unassigned");
      });
      return { ok: true, value: null };
    },
  };
}
