import {
  givingSettingsGetBody,
  givingSettingsLinkBody,
  givingSettingsRefreshBody,
  givingSettingsSaveBody,
  type GivingSettingsRefreshResponse,
  type GivingSettingsResponse,
} from "@community-hub/contracts/giving";
import { withAppTransaction } from "@community-hub/db";
import {
  GivingError,
  mapAccountStatus,
  publicDisplayName,
  type SettingsRecord,
  type SettingsRepository,
} from "@community-hub/giving";
import type { PaymentProvider } from "@community-hub/payments";
import {
  findGivingAccountByCommunity,
  findGivingCommunityName,
  getGivingReceiptDefault,
  registerGivingAccount,
} from "@community-hub/tenancy";

import type { GateRoute } from "./gate.js";
import { failure, givingKit, type GivingRouteDeps } from "./giving-route-kit.js";

const SETTINGS = "giving.settings";
const BASE = "/v1/giving/settings";
const ONBOARDING = "giving.payments.onboarding";
const SAVED = "giving.settings.saved";

export type GivingSettingsPorts = {
  settings: SettingsRepository;
  payments: PaymentProvider;
};

export type GivingSettingsRouteDeps = GivingRouteDeps<GivingSettingsPorts> & {
  /** The admin's origin. Stripe's return and refresh URLs are paths on it, with no query string. */
  adminOrigin: string | undefined;
};

function toResponse(
  record: SettingsRecord,
  stripeEmailsOff: boolean,
  defaultWording: string | null,
): GivingSettingsResponse {
  return {
    accountStatus: record.accountStatus,
    requirementsDue: record.requirementsDue,
    stripeEmailsOff,
    // Ready alone is not enough: until the operator records the Stripe-emails step, a donor would
    // get two receipts, so checkout stays closed.
    paymentsReady: record.accountStatus === "ready" && stripeEmailsOff,
    legalName: record.legalName,
    abn: record.abn,
    isDgr: record.isDgr,
    receiptPrefix: record.receiptPrefix,
    useDefaultWording: record.useDefaultWording,
    wording: record.wording,
    defaultWording,
    abnMissing: record.abn === null,
  };
}

export function givingSettingsRoutes(deps: GivingSettingsRouteDeps): GateRoute[] {
  const { handle, record, requireFresh } = givingKit(deps);

  const platform = <T>(run: (sql: never) => Promise<T>): Promise<T> =>
    deps.checkout("platform", (sql) => run(sql as never));

  async function stripeEmailsOff(communityId: string): Promise<boolean> {
    const account = await platform((sql) => findGivingAccountByCommunity(sql, communityId));
    return account?.stripeEmailsOffConfirmedAt != null;
  }

  const get: GateRoute["handle"] = (request, context) =>
    handle(request, context, givingSettingsGetBody, SETTINGS, async ({ scope, ports }) => {
      const stored = await ports.settings.get(scope);
      const off = await stripeEmailsOff(scope.communityId);
      const wording = await platform((sql) => getGivingReceiptDefault(sql));
      return Response.json(toResponse(stored, off, wording?.wording ?? null));
    });

  const save: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingSettingsSaveBody,
      SETTINGS,
      async ({ body, userId, scope, ports }) => {
        const saved = await ports.settings.save(
          scope,
          {
            legalName: body.legalName,
            abn: body.abn,
            isDgr: body.isDgr,
            receiptPrefix: body.receiptPrefix,
            useDefaultWording: body.useDefaultWording,
            wording: body.wording,
          },
          // Ids only: never the legal name, the ABN or the wording.
          { onCommitting: (tx) => record(tx, userId, SAVED, [scope.communityId]) },
        );
        const off = await stripeEmailsOff(scope.communityId);
        const wording = await platform((sql) => getGivingReceiptDefault(sql));
        return Response.json(toResponse(saved, off, wording?.wording ?? null));
      },
    );

  function pageUrl(): string | undefined {
    return deps.adminOrigin === undefined ? undefined : `${deps.adminOrigin}/giving/settings`;
  }

  const onboardingLink: GateRoute["handle"] = (request, context) =>
    handle(
      request,
      context,
      givingSettingsLinkBody,
      SETTINGS,
      async ({ userId, token, scope, sql, ports }) => {
        const url = pageUrl();
        if (url === undefined) {
          return failure(503, "unavailable");
        }
        const refused = await requireFresh(token);
        if (refused !== null) {
          return refused;
        }
        const stored = await ports.settings.get(scope);
        let accountRef = stored.providerAccountId;
        if (accountRef === null) {
          const name = await platform((db) => findGivingCommunityName(db, scope.communityId));
          const created = await ports.payments.onboardCommunity({
            clientRef: scope.communityId,
            displayName: publicDisplayName(name ?? ""),
          });
          const registered = await platform((db) =>
            registerGivingAccount(db, {
              providerAccountId: created.accountRef,
              communityId: scope.communityId,
              now: deps.now(),
            }),
          );
          if (!registered.ok) {
            return failure(409, "account_conflict");
          }
          await ports.settings.recordAccount(scope, created.accountRef);
          accountRef = created.accountRef;
        }
        // A fresh link every time: it lasts five minutes and works once.
        const link = await ports.payments.onboardingLink(accountRef, url, url);
        await withAppTransaction(sql, scope, (tx) =>
          record(tx, userId, ONBOARDING, [scope.communityId]),
        );
        return Response.json({ url: link.url });
      },
    );

  const dashboardLink: GateRoute["handle"] = (request, context) =>
    handle(request, context, givingSettingsLinkBody, SETTINGS, async ({ token, scope, ports }) => {
      const stored = await ports.settings.get(scope);
      if (stored.providerAccountId === null) {
        throw new GivingError("payments_not_set_up");
      }
      // Only a Ready account has a dashboard worth opening; Restricted is sent to set-up.
      if (stored.accountStatus !== "ready") {
        throw new GivingError("payments_not_ready");
      }
      const refused = await requireFresh(token);
      if (refused !== null) {
        return refused;
      }
      const link = await ports.payments.dashboardLink(stored.providerAccountId);
      return Response.json({ url: link.url });
    });

  const refreshStatus: GateRoute["handle"] = (request, context) =>
    handle(request, context, givingSettingsRefreshBody, SETTINGS, async ({ scope, ports }) => {
      const stored = await ports.settings.get(scope);
      if (stored.providerAccountId === null) {
        throw new GivingError("payments_not_set_up");
      }
      const claimed = await ports.settings.claimRefresh(scope);
      if (!claimed) {
        const unchanged: GivingSettingsRefreshResponse = {
          accountStatus: stored.accountStatus,
          requirementsDue: stored.requirementsDue,
          refreshed: false,
          fee: null,
        };
        return Response.json(unchanged);
      }
      const read = await ports.payments.getAccountStatus(stored.providerAccountId);
      const accountStatus = mapAccountStatus(read, stored.accountStatus);
      await ports.settings.applyStatus(scope, {
        accountStatus,
        requirementsDue: read.requirementsDue,
      });
      const answer: GivingSettingsRefreshResponse = {
        accountStatus,
        requirementsDue: read.requirementsDue,
        refreshed: true,
        fee: {
          type: read.fee.type,
          percentBasisPoints: read.fee.percentBasisPoints,
          fixedMinor: read.fee.fixedMinor,
          gstInclusive: read.fee.gstInclusive,
        },
      };
      return Response.json(answer);
    });

  return [
    { method: "POST", pattern: `${BASE}/get`, surface: "tenant", billing: "read", handle: get },
    { method: "POST", pattern: `${BASE}/save`, surface: "tenant", billing: "write", handle: save },
    {
      method: "POST",
      pattern: `${BASE}/onboarding-link`,
      surface: "tenant",
      billing: "write",
      handle: onboardingLink,
    },
    {
      method: "POST",
      pattern: `${BASE}/dashboard-link`,
      surface: "tenant",
      billing: "read",
      handle: dashboardLink,
    },
    {
      method: "POST",
      pattern: `${BASE}/refresh-status`,
      surface: "tenant",
      billing: "write",
      handle: refreshStatus,
    },
  ];
}
