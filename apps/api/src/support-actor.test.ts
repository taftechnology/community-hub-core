import { describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ readSession: vi.fn(), readSupportSession: vi.fn() }));
vi.mock("@community-hub/identity", () => identity);

import {
  auditActor,
  resolveCaller,
  SUPPORT_PERMISSIONS,
  SUPPORT_SESSION_ROUTES,
  supportAllows,
  supportInScope,
  type Caller,
} from "./support-actor.js";

const NOW = new Date("2026-12-14T12:00:00Z");
const ORG = "11111111-1111-4111-8111-111111111111";
const COMMUNITY = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const support: Caller = { kind: "support", userId: OTHER, orgId: ORG, communityId: COMMUNITY };

function resolve(route: string, supportRoutes?: ReadonlySet<string>) {
  return resolveCaller({} as never, {} as never, "arn", {
    token: "t",
    route,
    now: NOW,
    ...(supportRoutes === undefined ? {} : { supportRoutes }),
  });
}

describe("the support actor", () => {
  it("refuses a support token on a route that is not on the list", async () => {
    identity.readSession.mockResolvedValue(null);
    identity.readSupportSession.mockResolvedValue({
      userId: OTHER,
      sessionId: "s",
      orgId: ORG,
      communityId: COMMUNITY,
    });
    expect(await resolve("POST /v1/groups/list")).toBeNull();
    expect(identity.readSupportSession).not.toHaveBeenCalled();
  });

  it("accepts a support token on a route on the list, and a test route proves the mechanism", async () => {
    identity.readSession.mockResolvedValue(null);
    identity.readSupportSession.mockResolvedValue({
      userId: OTHER,
      sessionId: "s",
      orgId: ORG,
      communityId: COMMUNITY,
    });
    expect(await resolve("POST /v1/test/route", new Set(["POST /v1/test/route"]))).toEqual(support);
    expect(SUPPORT_SESSION_ROUTES.has("POST /v1/test/route")).toBe(false);
    expect(await resolve("POST /v1/auth/session/end")).toEqual(support);
  });

  it("answers a signed-in user as a user, before looking for a support session", async () => {
    identity.readSupportSession.mockClear();
    identity.readSession.mockResolvedValue({ userId: OTHER, sessionId: "s" });
    expect(await resolve("POST /v1/auth/session/end")).toEqual({ kind: "user", userId: OTHER });
    expect(identity.readSupportSession).not.toHaveBeenCalled();
  });

  it("gives a support caller only the support permissions", () => {
    for (const permission of SUPPORT_PERMISSIONS) {
      expect(supportAllows(support, permission)).toBe(true);
    }
    for (const permission of ["people.view", "people.manage", "roles.manage", "users.invite"]) {
      expect(supportAllows(support, permission), permission).toBe(false);
    }
    expect([...SUPPORT_PERMISSIONS].sort()).toEqual([
      "bulletins.manage",
      "entitlements.manage",
      "entitlements.view",
      "events.manage",
      "giving.manage",
      "notices.approve",
      "notices.manage",
      "service_times.manage",
    ]);
    expect(supportAllows({ kind: "user", userId: OTHER }, "people.view")).toBe(true);
  });

  it("keeps a support caller in its own community", () => {
    expect(supportInScope(support, { orgId: ORG, communityId: COMMUNITY })).toBe(true);
    expect(supportInScope(support, { orgId: ORG, communityId: OTHER })).toBe(false);
    expect(supportInScope(support, { orgId: OTHER, communityId: COMMUNITY })).toBe(false);
    expect(
      supportInScope({ kind: "user", userId: OTHER }, { orgId: OTHER, communityId: OTHER }),
    ).toBe(true);
  });

  it("names the operator, with actor kind support, in the audit", () => {
    expect(auditActor(support)).toEqual({ actorKind: "support", actorId: OTHER });
    expect(auditActor({ kind: "user", userId: ORG })).toEqual({ actorKind: "user", actorId: ORG });
  });
});
