// The link in every broadcast and a mail app's one-click request (spec
// 2026-12-23-broadcast-messages, "Unsubscribe"). No sign-in, billing exempt, and honoured whether
// or not the community can send. Opening the link writes nothing, because mail scanners open
// links. A POST's body is never read: the server caps it at its usual size.

import {
  blockRecipient,
  resolveUnsubscribe,
  UNSUBSCRIBE_PATH,
  type BroadcastSenderDeps,
  type UnsubscribeLink,
} from "@community-hub/communications";
import { getProfile } from "@community-hub/community-info";
import { withAppTransaction } from "@community-hub/db";
import { getRequestContext } from "@community-hub/kernel";

import { recordedCommunityName } from "./broadcast-sender.js";
import type { Checkout } from "./checkout.js";
import { presentedHostname, type GateRoute } from "./gate.js";
import type { BillingLogFields } from "./index.js";
import { unsubscribeResponse, type UnsubscribePage } from "./unsubscribe-page.js";

// 32 random bytes in base64url, as the sender makes them.
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

type AppSql = Parameters<Parameters<BroadcastSenderDeps["app"]>[0]>[0];

export type UnsubscribeRouteDeps = {
  checkout: Checkout<unknown>;
  apiHostname: string;
  now: () => Date;
  log: (message: string, fields: BillingLogFields) => void;
};

export function unsubscribeRoutes(deps: UnsubscribeRouteDeps): GateRoute[] {
  const host = deps.apiHostname.toLowerCase();
  const { checkout } = deps;
  const app: BroadcastSenderDeps["app"] = (run) => checkout("app", (sql) => run(sql as AppSql));

  async function communityName({ scope }: UnsubscribeLink): Promise<string> {
    const profile = await app((sql) =>
      withAppTransaction(sql, scope, (tx) => getProfile(tx, scope)),
    );
    return profile?.siteTitle || recordedCommunityName(checkout, scope);
  }

  async function pageFor(method: "GET" | "POST", token: string): Promise<UnsubscribePage> {
    if (!TOKEN.test(token)) {
      return { kind: "expired" };
    }
    const link = await resolveUnsubscribe(app, token);
    if (link === null) {
      return { kind: "expired" };
    }
    // Read before the write, so a failed read never leaves a block behind an error page.
    const community = await communityName(link);
    if (method === "GET") {
      return { kind: "live", community };
    }
    const blocked = await app((sql) =>
      withAppTransaction(sql, link.scope, (tx) =>
        blockRecipient(tx, link.scope, {
          broadcastId: link.broadcastId,
          token,
          now: deps.now(),
        }),
      ),
    );
    return blocked ? { kind: "done", community } : { kind: "expired" };
  }

  return (["GET", "POST"] as const).map((method) => ({
    method,
    pattern: UNSUBSCRIBE_PATH,
    surface: "tenant",
    billing: "exempt",
    handle: async (request) => {
      if (presentedHostname(request) !== host) {
        return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
      }
      let page: UnsubscribePage;
      try {
        page = await pageFor(method, new URL(request.url).searchParams.get("t") ?? "");
      } catch {
        // Never "done" when we can't tell.
        page = { kind: "failed" };
      }
      const response = unsubscribeResponse(page);
      // The pattern, never the path or the query: the token stays out of logs.
      deps.log("request", {
        path: UNSUBSCRIBE_PATH,
        status: response.status,
        requestId: getRequestContext().requestId,
      });
      return response;
    },
  }));
}
