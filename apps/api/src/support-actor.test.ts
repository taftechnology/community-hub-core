import { describe, expect, it, vi } from "vitest";

const identity = vi.hoisted(() => ({ readSession: vi.fn(), readSupportSession: vi.fn() }));
vi.mock("@community-hub/identity", () => identity);
const db = vi.hoisted(() => ({ appendAuditEvent: vi.fn() }));
vi.mock("@community-hub/db", () => db);

import { PURPOSES, requiredPermissions } from "@community-hub/files";
import {
  auditActor,
  auditWrite,
  refusal,
  SUPPORT_WRITE_PURPOSES,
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

  it("holds none of the permissions a life event photo needs", () => {
    const needed = requiredPermissions(PURPOSES.life_event_photo) ?? [];
    expect(needed).toHaveLength(2);
    for (const permission of needed) {
      expect(SUPPORT_PERMISSIONS.has(permission), permission).toBe(false);
    }
  });

  it("holds none of the permissions a volunteer document needs", () => {
    const needed = requiredPermissions(PURPOSES.volunteer_document) ?? [];
    expect(needed).toEqual(["volunteers.manage"]);
    for (const permission of needed) {
      expect(SUPPORT_PERMISSIONS.has(permission), permission).toBe(false);
    }
  });

  it("holds none of the permissions a record document needs", () => {
    const needed = requiredPermissions(PURPOSES.record_document) ?? [];
    expect(needed).toEqual(["records.manage"]);
    for (const permission of needed) {
      expect(SUPPORT_PERMISSIONS.has(permission), permission).toBe(false);
    }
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

  it("refuses a support caller with support_session_refused, and staff with an empty 403", async () => {
    const answer = refusal(support);
    expect(answer.status).toBe(403);
    expect(await answer.json()).toEqual({ error: "support_session_refused" });
    const staff = refusal({ kind: "user", userId: OTHER });
    expect(staff.status).toBe(403);
    expect(await staff.text()).toBe("");
  });

  it("writes the route's row as support and then one support.session.action row", async () => {
    db.appendAuditEvent.mockReset();
    const tx = {} as never;
    await auditWrite(tx, support, "/v1/engagement/bulletins/save", COMMUNITY, {
      action: "engagement.bulletin.saved",
      purpose: "engagement.bulletin.saved",
      targetIds: [OTHER],
    });
    expect(db.appendAuditEvent.mock.calls.map((call) => call[1])).toEqual([
      {
        actorKind: "support",
        actorId: OTHER,
        action: "engagement.bulletin.saved",
        purpose: "engagement.bulletin.saved",
        targetIds: [OTHER],
      },
      {
        actorKind: "support",
        actorId: OTHER,
        action: "support.session.action",
        purpose: "support.action.bulletins_save",
        targetIds: [COMMUNITY],
      },
    ]);
  });

  it("writes staff rows as user, with no action row", async () => {
    db.appendAuditEvent.mockReset();
    await auditWrite(
      {} as never,
      { kind: "user", userId: OTHER },
      "/v1/engagement/bulletins/save",
      COMMUNITY,
      {
        action: "engagement.bulletin.saved",
        purpose: "engagement.bulletin.saved",
        targetIds: [OTHER],
      },
    );
    expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
    expect(db.appendAuditEvent.mock.calls[0]?.[1]).toMatchObject({ actorKind: "user" });
  });

  it("refuses to write a support action for a route with no audit purpose", async () => {
    await expect(
      auditWrite({} as never, support, "/v1/not/a/route", COMMUNITY, null),
    ).rejects.toThrow();
  });

  it("gives an audit purpose only to routes that are on the list", () => {
    for (const pattern of SUPPORT_WRITE_PURPOSES.keys()) {
      expect(SUPPORT_SESSION_ROUTES.has(`POST ${pattern}`), pattern).toBe(true);
    }
  });
});

describe("the support-session route list", () => {
  it("dash pin 38: the admin-session lists hold the three dashboard reads and nothing for enquiries or giving", () => {
    for (const kind of ["events", "bulletins", "notices"]) {
      expect(SUPPORT_SESSION_ROUTES.has(`POST /v1/engagement/${kind}/recent`), kind).toBe(true);
    }
    const forbidden = [...SUPPORT_SESSION_ROUTES].filter(
      (route) => route.includes("/v1/enquiries/") || route.includes("/v1/giving/finance"),
    );
    expect(forbidden).toEqual([]);
  });
});
