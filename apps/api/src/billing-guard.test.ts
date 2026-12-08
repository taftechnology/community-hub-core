import { beforeEach, describe, expect, it, vi } from "vitest";
import { BillingReadOnly } from "@community-hub/billing";

const access = vi.hoisted(() => ({
  holdsAnyGrant: vi.fn(),
}));

const billing = vi.hoisted(() => ({
  assertWritable: vi.fn(),
}));

const db = vi.hoisted(() => ({
  withAppTransaction: vi.fn(),
}));

const tenancy = vi.hoisted(() => ({
  isCommunitySuspended: vi.fn(),
}));

vi.mock("@community-hub/access", () => ({
  holdsAnyGrant: access.holdsAnyGrant,
}));

vi.mock("@community-hub/billing", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/billing")>("@community-hub/billing");
  return {
    ...actual,
    assertWritable: billing.assertWritable,
  };
});

vi.mock("@community-hub/tenancy", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/tenancy")>("@community-hub/tenancy");
  return {
    ...actual,
    isCommunitySuspended: tenancy.isCommunitySuspended,
  };
});

vi.mock("@community-hub/db", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/db")>("@community-hub/db");
  return {
    ...actual,
    withAppTransaction: db.withAppTransaction,
  };
});

import {
  assertCommunityWritable,
  CommunitySuspended,
  guardWrite,
  type BillingGuardDeps,
} from "./billing-guard.js";
import type { Role } from "./checkout.js";

const ORG = "00000000-0000-4000-8000-000000000010";
const COMMUNITY = "00000000-0000-4000-8000-000000000011";
const USER = "00000000-0000-4000-8000-000000000002";
const FIXED_NOW = new Date("2026-10-19T00:00:00.000Z");

describe("billing-guard", () => {
  const checkoutRoles: Role[] = [];
  const logCalls: { message: string; fields: Record<string, unknown> }[] = [];

  function makeDeps(overrides: Partial<BillingGuardDeps> = {}): BillingGuardDeps {
    return {
      checkout: async (role, run) => {
        checkoutRoles.push(role);
        return run({} as never);
      },
      now: () => FIXED_NOW,
      guardLog: (message, fields) => {
        logCalls.push({ message, fields: fields as Record<string, unknown> });
      },
      ...overrides,
    };
  }

  beforeEach(() => {
    checkoutRoles.length = 0;
    logCalls.length = 0;
    access.holdsAnyGrant.mockReset();
    billing.assertWritable.mockReset();
    db.withAppTransaction.mockReset();
    tenancy.isCommunitySuspended.mockReset();
    tenancy.isCommunitySuspended.mockResolvedValue(false);

    db.withAppTransaction.mockImplementation(
      async (_sql: unknown, _scope: unknown, fn: (tx: unknown) => Promise<unknown>) => fn({}),
    );
    access.holdsAnyGrant.mockResolvedValue(true);
    billing.assertWritable.mockResolvedValue("ok");
  });

  it("returns null with no checkout calls on read or exempt marking", async () => {
    const deps = makeDeps();
    const readRes = await guardWrite(deps, { orgId: ORG, communityId: COMMUNITY }, USER, {
      billing: "read",
      pattern: "/v1/access/grants/list",
    });
    expect(readRes).toBeNull();
    expect(checkoutRoles).toEqual([]);

    const exemptRes = await guardWrite(deps, { orgId: ORG, communityId: COMMUNITY }, USER, {
      billing: "exempt",
      pattern: "/v1/billing/status",
    });
    expect(exemptRes).toBeNull();
    expect(checkoutRoles).toEqual([]);
  });

  it("returns null and never checks out the platform role when caller holds no grant (pin 10)", async () => {
    access.holdsAnyGrant.mockResolvedValueOnce(false);
    const deps = makeDeps();

    const res = await guardWrite(deps, { orgId: ORG, communityId: COMMUNITY }, USER, {
      billing: "write",
      pattern: "/v1/access/grants",
    });

    expect(res).toBeNull();
    expect(checkoutRoles).toEqual(["app"]);
    expect(billing.assertWritable).not.toHaveBeenCalled();
    expect(access.holdsAnyGrant).toHaveBeenCalledWith(expect.anything(), USER);
  });

  describe("grant plus each state (pin 11)", () => {
    it.each([
      ["none", 402],
      ["read_only", 402],
    ] as const)(
      "returns %s with empty body for blocking state %s",
      async (state, expectedStatus) => {
        billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly(state));
        const deps = makeDeps();

        const res = await guardWrite(deps, { orgId: ORG, communityId: COMMUNITY }, USER, {
          billing: "write",
          pattern: "/v1/access/grants",
        });

        expect(res).not.toBeNull();
        expect(res?.status).toBe(expectedStatus);
        expect(await res?.text()).toBe("");
        expect(checkoutRoles).toEqual(["app", "platform"]);
        expect(db.withAppTransaction).toHaveBeenCalledWith(
          expect.anything(),
          { orgId: ORG, communityId: COMMUNITY },
          expect.any(Function),
        );
        expect(access.holdsAnyGrant).toHaveBeenCalledWith(expect.anything(), USER);
        expect(billing.assertWritable).toHaveBeenCalledWith(expect.anything(), ORG, FIXED_NOW);
      },
    );

    it.each(["invoiced", "ok", "retrying", "grace"] as const)(
      "returns null for writable state %s",
      async (state) => {
        billing.assertWritable.mockResolvedValueOnce(state);
        const deps = makeDeps();

        const res = await guardWrite(deps, { orgId: ORG, communityId: COMMUNITY }, USER, {
          billing: "write",
          pattern: "/v1/access/grants",
        });

        expect(res).toBeNull();
        expect(checkoutRoles).toEqual(["app", "platform"]);
        expect(db.withAppTransaction).toHaveBeenCalledWith(
          expect.anything(),
          { orgId: ORG, communityId: COMMUNITY },
          expect.any(Function),
        );
        expect(access.holdsAnyGrant).toHaveBeenCalledWith(expect.anything(), USER);
        expect(billing.assertWritable).toHaveBeenCalledWith(expect.anything(), ORG, FIXED_NOW);
      },
    );
  });

  describe("failure cases (pin 12)", () => {
    it("returns 503 with empty body when holdsAnyGrant throws", async () => {
      access.holdsAnyGrant.mockRejectedValueOnce(new Error("app db failure"));
      const deps = makeDeps();

      const res = await guardWrite(deps, { orgId: ORG, communityId: COMMUNITY }, USER, {
        billing: "write",
        pattern: "/v1/access/grants",
      });

      expect(res).not.toBeNull();
      expect(res?.status).toBe(503);
      expect(await res?.text()).toBe("");
      expect(billing.assertWritable).not.toHaveBeenCalled();
    });

    it("returns 503 with empty body when assertWritable throws an unexpected error", async () => {
      billing.assertWritable.mockRejectedValueOnce(new Error("platform db outage"));
      const deps = makeDeps();

      const res = await guardWrite(deps, { orgId: ORG, communityId: COMMUNITY }, USER, {
        billing: "write",
        pattern: "/v1/access/grants",
      });

      expect(res).not.toBeNull();
      expect(res?.status).toBe(503);
      expect(await res?.text()).toBe("");
    });
  });

  it("logs billing_write_blocked with exactly path and organisationId on 402, and body is empty (pins 11, 13)", async () => {
    billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly("read_only"));
    const deps = makeDeps();

    const res = await guardWrite(deps, { orgId: ORG, communityId: COMMUNITY }, USER, {
      billing: "write",
      pattern: "/v1/access/grants",
    });

    expect(res).not.toBeNull();
    expect(res?.status).toBe(402);
    expect(await res?.text()).toBe("");

    expect(logCalls).toHaveLength(1);
    expect(logCalls[0]?.message).toBe("billing_write_blocked");
    expect(logCalls[0]?.fields).toEqual({
      path: "/v1/access/grants",
      organisationId: ORG,
    });
    expect(Object.keys(logCalls[0]?.fields ?? {})).toEqual(["path", "organisationId"]);
    expect(billing.assertWritable).toHaveBeenCalledWith(expect.anything(), ORG, FIXED_NOW);
  });

  it("returns empty 402 for an error named BillingReadOnly that is not an instance of the imported class", async () => {
    const duplicate = new Error("Organisation is read-only");
    duplicate.name = "BillingReadOnly";
    billing.assertWritable.mockRejectedValueOnce(duplicate);
    const deps = makeDeps();

    const res = await guardWrite(deps, { orgId: ORG, communityId: COMMUNITY }, USER, {
      billing: "write",
      pattern: "/v1/access/grants",
    });

    expect(res).not.toBeNull();
    expect(res?.status).toBe(402);
    expect(await res?.text()).toBe("");
    expect(logCalls).toHaveLength(1);
    expect(logCalls[0]?.message).toBe("billing_write_blocked");
  });
  describe("suspension (spec D3, setting 10)", () => {
    const scope = { orgId: ORG, communityId: COMMUNITY };
    const write = { billing: "write", pattern: "/v1/access/grants" } as const;

    it("answers 423 community_suspended for a grant holder, and the check is per community", async () => {
      tenancy.isCommunitySuspended.mockResolvedValueOnce(true);
      const res = await guardWrite(makeDeps(), scope, USER, write);

      expect(res?.status).toBe(423);
      expect(res?.headers.get("content-type")).toContain("application/json");
      expect(await res?.json()).toEqual({ error: "community_suspended" });
      // The question names the community and its organisation, never the organisation alone.
      expect(tenancy.isCommunitySuspended).toHaveBeenCalledWith(expect.anything(), scope);
    });

    it("logs the blocked write by path and organisation only", async () => {
      tenancy.isCommunitySuspended.mockResolvedValueOnce(true);
      await guardWrite(makeDeps(), scope, USER, write);

      expect(logCalls).toEqual([
        {
          message: "community_write_blocked",
          fields: { path: "/v1/access/grants", organisationId: ORG },
        },
      ]);
    });

    it("answers 402, not 423, when billing is read-only and the community is suspended", async () => {
      billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly("read_only"));
      tenancy.isCommunitySuspended.mockResolvedValue(true);
      const res = await guardWrite(makeDeps(), scope, USER, write);

      expect(res?.status).toBe(402);
      expect(await res?.text()).toBe("");
    });

    it("never reads suspension for a caller with no grant: a non-member gets the normal null, not 423", async () => {
      access.holdsAnyGrant.mockResolvedValueOnce(false);
      tenancy.isCommunitySuspended.mockResolvedValue(true);
      const res = await guardWrite(makeDeps(), scope, USER, write);

      expect(res).toBeNull();
      expect(tenancy.isCommunitySuspended).not.toHaveBeenCalled();
    });

    it("never reads suspension on a read or exempt route", async () => {
      tenancy.isCommunitySuspended.mockResolvedValue(true);
      expect(
        await guardWrite(makeDeps(), scope, USER, { billing: "read", pattern: "/r" }),
      ).toBeNull();
      expect(
        await guardWrite(makeDeps(), scope, USER, { billing: "exempt", pattern: "/e" }),
      ).toBeNull();
      expect(tenancy.isCommunitySuspended).not.toHaveBeenCalled();
    });

    it("answers 503 when the suspension read fails", async () => {
      tenancy.isCommunitySuspended.mockRejectedValueOnce(new Error("platform db outage"));
      const res = await guardWrite(makeDeps(), scope, USER, write);

      expect(res?.status).toBe(503);
      expect(await res?.text()).toBe("");
    });

    it("lets a sweep through a suspended community with { suspension: 'ignore' }, and still honours billing", async () => {
      tenancy.isCommunitySuspended.mockResolvedValue(true);
      expect(await guardWrite(makeDeps(), scope, USER, write, { suspension: "ignore" })).toBeNull();
      expect(tenancy.isCommunitySuspended).not.toHaveBeenCalled();

      billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly("read_only"));
      const res = await guardWrite(makeDeps(), scope, USER, write, { suspension: "ignore" });
      expect(res?.status).toBe(402);
    });

    it("assertCommunityWritable: billing first, then suspension, with the platform role", async () => {
      tenancy.isCommunitySuspended.mockResolvedValue(true);
      billing.assertWritable.mockRejectedValueOnce(new BillingReadOnly("none"));
      await expect(assertCommunityWritable(makeDeps(), scope)).rejects.toBeInstanceOf(
        BillingReadOnly,
      );
      expect(tenancy.isCommunitySuspended).not.toHaveBeenCalled();

      await expect(assertCommunityWritable(makeDeps(), scope)).rejects.toBeInstanceOf(
        CommunitySuspended,
      );
      await expect(
        assertCommunityWritable(makeDeps(), scope, { suspension: "ignore" }),
      ).resolves.toBeUndefined();
      expect(checkoutRoles.every((role) => role === "platform")).toBe(true);
    });
  });
});
