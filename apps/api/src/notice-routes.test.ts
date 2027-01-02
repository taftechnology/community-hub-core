import { BillingReadOnly } from "@community-hub/billing";
import type { EntitlementSnapshot } from "@community-hub/entitlements-eval";
import { NoticesError } from "@community-hub/engagement";
import { withRequest } from "@community-hub/kernel";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DeletedItemsError } from "@community-hub/db";

const identity = vi.hoisted(() => ({ readSession: vi.fn() }));
const tenancy = vi.hoisted(() => ({
  findCommunityBySlug: vi.fn(),
  isCommunitySuspended: vi.fn(async () => false),
}));
const access = vi.hoisted(() => ({ holdsPermission: vi.fn(), holdsAnyGrant: vi.fn() }));
const billing = vi.hoisted(() => ({ assertWritable: vi.fn() }));
const entitlements = vi.hoisted(() => ({ readSnapshot: vi.fn() }));
const people = vi.hoisted(() => ({ readLinkedContacts: vi.fn() }));
const usage = vi.hoisted(() => ({ recordNoticeUsage: vi.fn(async () => undefined) }));
const db = vi.hoisted(() => ({
  withAppTransaction: vi.fn(),
  appendAuditEvent: vi.fn(async () => ({ id: "audit-1", seq: "1" })),
}));

vi.mock("@community-hub/identity", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/identity")>("@community-hub/identity");
  return { ...actual, readSession: identity.readSession };
});
vi.mock("@community-hub/tenancy", () => tenancy);
vi.mock("@community-hub/access", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/access")>("@community-hub/access");
  return {
    ...actual,
    holdsPermission: access.holdsPermission,
    holdsAnyGrant: access.holdsAnyGrant,
  };
});
vi.mock("@community-hub/billing", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/billing")>("@community-hub/billing");
  return { ...actual, assertWritable: billing.assertWritable };
});
vi.mock("@community-hub/entitlements", () => ({ readSnapshot: entitlements.readSnapshot }));
vi.mock("@community-hub/people", async () => {
  const actual =
    await vi.importActual<typeof import("@community-hub/people")>("@community-hub/people");
  return { ...actual, readLinkedContacts: people.readLinkedContacts };
});
vi.mock("@community-hub/db", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/db")>("@community-hub/db");
  return {
    ...actual,
    withAppTransaction: db.withAppTransaction,
    appendAuditEvent: db.appendAuditEvent,
  };
});
vi.mock("@community-hub/engagement", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/engagement")>(
    "@community-hub/engagement",
  );
  return { ...actual, recordNoticeUsage: usage.recordNoticeUsage };
});

import type { RouteContext } from "./gate.js";
import { noticeRoutes, type NoticePorts, type NoticeRouteDeps } from "./notice-routes.js";

const API_HOSTNAME = "au.api.example.test";
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const USER = "00000000-0000-4000-8000-000000000002";
const ORG = "00000000-0000-4000-8000-000000000010";
const COMMUNITY = "00000000-0000-4000-8000-000000000020";
const ID = "00000000-0000-4000-8000-000000000050";
const SLUG = "parish-of-st-mary";
const CLOCK = new Date("2026-12-12T02:00:00Z");
const TOKEN = "valid-token-example";
const BASE = "/v1/engagement/notices";
const ZONE = "Australia/Sydney";
const VERSION = "2026-12-12T01:00:00.000Z";

const MANAGE = "notices.manage";
const APPROVE = "notices.approve";

// Sentinels: none may reach a log line or an audit event. Each is split so no scanner matches it.
const TITLE_SENTINEL = "TITLE-" + "SENTINEL";
const BODY_SENTINEL = "BODY-" + "SENTINEL";
const LINK_SENTINEL = "https://example.org/" + "LINK-" + "SENTINEL";
const REASON_SENTINEL = "REASON-" + "SENTINEL";
const SECRET_FAILURE = "FAILURE-" + "SECRET host db.internal select * from app.notices";
const AUTHOR_NAME = "Ada Testwoman";

const CREATE = {
  communitySlug: SLUG,
  timeZone: ZONE,
  title: TITLE_SENTINEL,
  html: `<p>${BODY_SENTINEL}</p>`,
  link: LINK_SENTINEL,
  category: "general",
  priority: "medium",
  publishDate: "2026-12-12",
  expiryDate: "2026-12-31",
  isActive: true,
};
const ONE = { communitySlug: SLUG, timeZone: ZONE, id: ID };
const BODIES: Record<string, unknown> = {
  list: { communitySlug: SLUG, timeZone: ZONE },
  recent: { communitySlug: SLUG },
  get: ONE,
  view: ONE,
  export: { communitySlug: SLUG, timeZone: ZONE },
  create: CREATE,
  update: { ...CREATE, id: ID, expectedUpdatedAt: VERSION },
  duplicate: ONE,
  delete: { communitySlug: SLUG, ids: [ID] },
  approve: { ...ONE, expectedUpdatedAt: VERSION },
  reject: { ...ONE, expectedUpdatedAt: VERSION, reason: REASON_SENTINEL },
  pin: ONE,
  unpin: ONE,
  "deleted/list": { communitySlug: SLUG },
  restore: { communitySlug: SLUG, id: ID },
  "delete-now": { communitySlug: SLUG, id: ID },
};
const NAMES = Object.keys(BODIES);
const READS = ["list", "get", "view", "export"];
/** The Deleted list is read with the permission that deletes. */
const MANAGE_READS = ["deleted/list"];
const MANAGE_WRITES = ["create", "update", "duplicate", "delete", "restore", "delete-now"];
const APPROVE_WRITES = ["approve", "reject", "pin", "unpin"];
const WRITES = [...MANAGE_WRITES, ...APPROVE_WRITES];
/** Restore and Delete now answer with nothing in it. */
const success = (name: string): number => (name === "restore" || name === "delete-now" ? 204 : 200);

function snapshot(overrides: Partial<EntitlementSnapshot> = {}): EntitlementSnapshot {
  return {
    organisationId: ORG,
    communityId: COMMUNITY,
    region: "au",
    planKey: "standard",
    loadedAt: CLOCK,
    planEntitlements: [{ key: "module.engagement", limit: null }],
    addOnEntitlements: [],
    allocations: ["module.engagement"],
    toggles: [],
    overrides: [],
    flags: [],
    ...overrides,
  };
}

const TX = { marker: "the repository transaction" };

type Hooks = { onCommitting?: (tx: unknown, row: unknown) => Promise<void> };

async function runHook(hooks: Hooks | undefined, row: unknown): Promise<unknown> {
  await hooks?.onCommitting?.(TX, row);
  return row;
}

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    title: TITLE_SENTINEL,
    html: `<p>${BODY_SENTINEL}</p>`,
    excerpt: BODY_SENTINEL,
    link: LINK_SENTINEL,
    category: "general",
    priority: "medium",
    status: "live",
    approval: "approved",
    approvedBy: USER,
    approvedAt: new Date("2026-12-11T00:00:00Z"),
    rejectReason: null,
    isActive: true,
    pinnedAt: null,
    publishDate: "2026-12-12",
    expiryDate: "2026-12-31",
    views: 1,
    authorUserId: USER,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date(VERSION),
    ...overrides,
  };
}

function csvRow(overrides: Record<string, unknown> = {}) {
  return {
    title: TITLE_SENTINEL,
    category: "general",
    priority: "medium",
    status: "live",
    approval: "approved",
    isActive: true,
    pinned: false,
    authorUserId: USER,
    publishDate: "2026-12-12",
    expiryDate: null,
    views: 3,
    link: null,
    ...overrides,
  };
}

type RowJson = { id: string; title: string; author: string; pinned: boolean; views: number };
type ListJson = { notices: RowJson[]; stats: { total: number }; page: number; pageSize: number };

describe("notice routes", () => {
  const notices = {
    recent: vi.fn(),
    list: vi.fn(),
    listForExport: vi.fn(),
    get: vi.fn(),
    view: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    approve: vi.fn(),
    reject: vi.fn(),
    pin: vi.fn(),
    unpin: vi.fn(),
    duplicate: vi.fn(),
    deleteMany: vi.fn(),
    listDeleted: vi.fn(),
    restore: vi.fn(),
    deleteNow: vi.fn(),
  };
  const logged: unknown[] = [];
  let held = new Set<string>();

  function grant(...permissions: string[]): void {
    held = new Set(permissions);
  }

  function ports(): NoticePorts {
    return { notices } as unknown as NoticePorts;
  }

  function makeDeps(overrides: Partial<NoticeRouteDeps> = {}): NoticeRouteDeps {
    return {
      checkout: (_role, run) => run({} as never),
      kms: {} as NoticeRouteDeps["kms"],
      keyArn: "synthetic",
      now: () => CLOCK,
      apiHostname: API_HOSTNAME,
      sendingEnabled: () => true,
      pushSendingEnabled: async () => false,
      log: (message, fields) => {
        logged.push({ message, fields });
      },
      guardLog: (message, fields) => {
        logged.push({ message, fields });
      },
      ports,
      ...overrides,
    };
  }

  async function call(
    name: string,
    body: unknown = BODIES[name],
    options: {
      authorization?: string;
      hostname?: string;
      contentType?: string;
      deps?: NoticeRouteDeps;
    } = {},
  ): Promise<Response> {
    const deps = options.deps ?? makeDeps();
    const pathName = `${BASE}/${name}`;
    const route = noticeRoutes(deps).find((item) => item.pattern === pathName);
    if (route === undefined) {
      throw new Error(`Route not found: ${pathName}`);
    }
    const context: RouteContext = { pattern: route.pattern, billing: route.billing };
    const headers = new Headers({
      "x-community-hub-hostname": options.hostname ?? API_HOSTNAME,
    });
    const contentType = options.contentType ?? "application/json";
    if (contentType !== "") {
      headers.set("content-type", contentType);
    }
    const authorization = options.authorization ?? `Bearer ${TOKEN}`;
    if (authorization !== "") {
      headers.set("authorization", authorization);
    }
    return withRequest({ requestId: REQUEST_ID }, async () =>
      route.handle(
        new Request(`http://127.0.0.1${pathName}`, {
          method: "POST",
          headers,
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
        context,
      ),
    );
  }

  function repositoryCalls(): number {
    return Object.values(notices).reduce((sum, fn) => sum + fn.mock.calls.length, 0);
  }

  function auditActions(): string[] {
    return (db.appendAuditEvent.mock.calls as unknown as [unknown, { action: string }][]).map(
      ([, event]) => event.action,
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    logged.length = 0;
    grant(MANAGE, APPROVE);
    identity.readSession.mockResolvedValue({ userId: USER });
    tenancy.findCommunityBySlug.mockResolvedValue({ id: COMMUNITY, organisationId: ORG });
    tenancy.isCommunitySuspended.mockResolvedValue(false);
    entitlements.readSnapshot.mockResolvedValue(snapshot());
    access.holdsPermission.mockImplementation(
      async (_tx: unknown, _user: string, permission: string) => held.has(permission),
    );
    access.holdsAnyGrant.mockResolvedValue(true);
    billing.assertWritable.mockResolvedValue(undefined);
    people.readLinkedContacts.mockResolvedValue(new Map());
    db.withAppTransaction.mockImplementation((_sql, _scope, callback) =>
      callback(Object.assign(async () => [] as unknown[], {}) as never),
    );
    notices.recent.mockResolvedValue([]);
    notices.list.mockResolvedValue({
      notices: [record()],
      page: 1,
      pageSize: 25,
      total: 1,
      stats: { total: 1, active: 1, pending: 0, pinned: 0 },
    });
    notices.listForExport.mockResolvedValue([csvRow()]);
    notices.get.mockResolvedValue(record());
    notices.view.mockResolvedValue(record({ views: 2 }));
    notices.create.mockImplementation(async (_s: unknown, _i: unknown, _a: unknown, h?: Hooks) =>
      runHook(h, record()),
    );
    notices.update.mockImplementation(async (_s: unknown, _i: unknown, _a: unknown, h?: Hooks) =>
      runHook(h, record()),
    );
    notices.duplicate.mockImplementation(async (_s: unknown, _i: unknown, _a: unknown, h?: Hooks) =>
      runHook(h, record()),
    );
    notices.approve.mockImplementation(async (_s: unknown, _i: unknown, _a: unknown, h?: Hooks) =>
      runHook(h, record()),
    );
    notices.reject.mockImplementation(async (_s: unknown, _i: unknown, _a: unknown, h?: Hooks) =>
      runHook(h, record({ approval: "rejected", rejectReason: REASON_SENTINEL })),
    );
    notices.pin.mockImplementation(async (_s: unknown, _i: unknown, h?: Hooks) =>
      runHook(h, record({ pinnedAt: CLOCK })),
    );
    notices.unpin.mockImplementation(async (_s: unknown, _i: unknown, h?: Hooks) =>
      runHook(h, record()),
    );
    for (const write of [notices.restore, notices.deleteNow]) {
      write.mockImplementation(
        async (
          _scope: unknown,
          _id: unknown,
          hooks?: { onCommitting?: (tx: unknown, id: string) => Promise<void> },
        ) => {
          await hooks?.onCommitting?.(TX, ID);
        },
      );
    }
    notices.listDeleted.mockResolvedValue({ items: [], nextCursor: null });
    notices.deleteMany.mockImplementation(
      async (
        _scope: unknown,
        _ids: unknown,
        hooks?: { onCommitting?: (tx: unknown, ids: string[]) => Promise<void> },
      ) => {
        await hooks?.onCommitting?.(TX, [ID]);
        return 1;
      },
    );
  });

  it("registers the sixteen routes, reads and writes marked as such, with no ID or slug in a path", () => {
    const routes = noticeRoutes(makeDeps());
    expect(routes.map((r) => `${r.method} ${r.pattern}`).sort()).toEqual(
      NAMES.map((n) => `POST ${BASE}/${n}`).sort(),
    );
    for (const route of routes) {
      expect(route.surface).toBe("tenant");
      expect(route.method).toBe("POST");
      const name = route.pattern.slice(BASE.length + 1);
      expect(route.billing).toBe(WRITES.includes(name) ? "write" : "read");
      expect(route.pattern).not.toMatch(/[:{}]/);
    }
  });

  it("pin 74: only create and update are marked for a large body", () => {
    const marks = Object.fromEntries(
      noticeRoutes(makeDeps()).map((route) => [
        route.pattern.slice(BASE.length + 1),
        route.largeBody,
      ]),
    );
    for (const name of NAMES) {
      expect(marks[name], name).toBe(name === "create" || name === "update" ? "notice" : undefined);
    }
  });

  describe.each(NAMES)("%s guards", (name) => {
    it("returns 404 for a foreign hostname", async () => {
      expect((await call(name, undefined, { hostname: "foreign.example.test" })).status).toBe(404);
      expect(identity.readSession).not.toHaveBeenCalled();
    });

    it("returns 415 for a body that is not JSON", async () => {
      expect(
        (await call(name, JSON.stringify(BODIES[name]), { contentType: "text/plain" })).status,
      ).toBe(415);
    });

    it("returns 400 for a body with an extra key, no slug, or malformed JSON", async () => {
      expect((await call(name, { ...(BODIES[name] as object), extra: 1 })).status).toBe(400);
      const noSlug = { ...(BODIES[name] as Record<string, unknown>) };
      delete noSlug.communitySlug;
      expect((await call(name, noSlug)).status).toBe(400);
      expect((await call(name, "{nope")).status).toBe(400);
      expect(repositoryCalls()).toBe(0);
    });

    it("returns 401 without a bearer token and with an unknown session", async () => {
      expect((await call(name, undefined, { authorization: "" })).status).toBe(401);
      identity.readSession.mockResolvedValue(null);
      expect((await call(name)).status).toBe(401);
      expect(repositoryCalls()).toBe(0);
    });

    it("returns 403 for an unknown community", async () => {
      tenancy.findCommunityBySlug.mockResolvedValue(null);
      const response = await call(name);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("");
      expect(repositoryCalls()).toBe(0);
    });

    it("answers 200 with the right permission, the positive control of every refusal below", async () => {
      expect((await call(name)).status).toBe(success(name));
    });
  });

  it("pin 58: every notice write of a manager, and the Deleted list, need notices.manage and nothing else", async () => {
    for (const name of [...MANAGE_WRITES, ...MANAGE_READS]) {
      grant(MANAGE);
      expect((await call(name)).status, `${name} with manage`).toBe(success(name));

      grant(APPROVE);
      vi.mocked(db.appendAuditEvent).mockClear();
      const denied = await call(name);
      expect(denied.status, `${name} with approve only`).toBe(403);
      expect(await denied.text()).toBe("");
      expect(auditActions()).toEqual(["engagement.permission.denied"]);

      grant();
      expect((await call(name)).status, `${name} with neither`).toBe(403);
    }
    // Only the permission lookups made so far may have reached the repository: the 200s.
    expect(notices.create).toHaveBeenCalledTimes(1);
    expect(notices.update).toHaveBeenCalledTimes(1);
    expect(notices.duplicate).toHaveBeenCalledTimes(1);
    expect(notices.deleteMany).toHaveBeenCalledTimes(1);
    expect(notices.restore).toHaveBeenCalledTimes(1);
    expect(notices.deleteNow).toHaveBeenCalledTimes(1);
    expect(notices.listDeleted).toHaveBeenCalledTimes(1);
  });

  it("pin 59: approve, reject, pin and unpin need notices.approve and nothing else", async () => {
    for (const name of APPROVE_WRITES) {
      grant(APPROVE);
      expect((await call(name)).status, `${name} with approve`).toBe(200);

      grant(MANAGE);
      vi.mocked(db.appendAuditEvent).mockClear();
      const denied = await call(name);
      expect(denied.status, `${name} with manage only`).toBe(403);
      expect(await denied.text()).toBe("");
      expect(auditActions()).toEqual(["engagement.permission.denied"]);

      grant();
      expect((await call(name)).status, `${name} with neither`).toBe(403);
    }
    expect(notices.approve).toHaveBeenCalledTimes(1);
    expect(notices.reject).toHaveBeenCalledTimes(1);
    expect(notices.pin).toHaveBeenCalledTimes(1);
    expect(notices.unpin).toHaveBeenCalledTimes(1);
  });

  it("pin 60: list, get, view and export need either permission and nothing else", async () => {
    for (const name of READS) {
      grant(MANAGE);
      expect((await call(name)).status, `${name} with manage only`).toBe(200);
      grant(APPROVE);
      expect((await call(name)).status, `${name} with approve only`).toBe(200);
      grant(MANAGE, APPROVE);
      expect((await call(name)).status, `${name} with both`).toBe(200);

      grant();
      vi.mocked(db.appendAuditEvent).mockClear();
      const denied = await call(name);
      expect(denied.status, `${name} with neither`).toBe(403);
      expect(await denied.text()).toBe("");
      expect(auditActions()).toEqual(["engagement.permission.denied"]);
    }
    expect(notices.list).toHaveBeenCalledTimes(3);
    expect(notices.view).toHaveBeenCalledTimes(3);
  });

  it("a denial writes one audit row with the organisation and community ids and no title", async () => {
    grant();
    await call("create");
    expect(db.appendAuditEvent).toHaveBeenCalledTimes(1);
    expect(db.appendAuditEvent).toHaveBeenCalledWith(expect.anything(), {
      actorKind: "user",
      actorId: USER,
      action: "engagement.permission.denied",
      purpose: "engagement.permission.denied",
      targetIds: [ORG, COMMUNITY],
    });
    expect(JSON.stringify(db.appendAuditEvent.mock.calls)).not.toContain(TITLE_SENTINEL);
  });

  it("pin 62: the approval state comes from the caller's permission, not the request", async () => {
    for (const name of ["create", "update", "duplicate"]) {
      notices.create.mockClear();
      notices.update.mockClear();
      notices.duplicate.mockClear();
      const method = notices[name as "create" | "update" | "duplicate"];

      grant(MANAGE);
      expect((await call(name)).status).toBe(200);
      expect(method.mock.calls[0]?.[2], `${name} manage only`).toEqual({
        userId: USER,
        canApprove: false,
      });

      method.mockClear();
      grant(MANAGE, APPROVE);
      expect((await call(name)).status).toBe(200);
      expect(method.mock.calls[0]?.[2], `${name} both`).toEqual({ userId: USER, canApprove: true });
    }
  });

  it("pin 63: the entitlement is checked before the permission, with no denial row and no lookup", async () => {
    entitlements.readSnapshot.mockResolvedValue(
      snapshot({ planEntitlements: [], allocations: [] }),
    );
    for (const name of NAMES) {
      access.holdsPermission.mockClear();
      db.appendAuditEvent.mockClear();
      const response = await call(name);
      expect(response.status, name).toBe(403);
      expect(await response.text(), name).toBe("");
      expect(access.holdsPermission, name).not.toHaveBeenCalled();
      expect(db.appendAuditEvent, name).not.toHaveBeenCalled();
    }
    expect(repositoryCalls()).toBe(0);
  });

  it("pin 64: a write answers 402 when billing is read-only and 423 when suspended; a read answers 200", async () => {
    for (const name of WRITES) {
      billing.assertWritable.mockResolvedValue(undefined);
      expect((await call(name)).status, `${name} positive control`).toBe(success(name));
    }
    const callsAfterControls = repositoryCalls();

    billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
    for (const name of WRITES) {
      const response = await call(name);
      expect(response.status, `${name} read-only`).toBe(402);
      expect(await response.text()).toBe("");
    }
    for (const name of [...READS, ...MANAGE_READS]) {
      expect((await call(name)).status, `${name} read-only`).toBe(200);
    }
    expect(repositoryCalls()).toBe(callsAfterControls + READS.length + MANAGE_READS.length);

    billing.assertWritable.mockResolvedValue(undefined);
    tenancy.isCommunitySuspended.mockResolvedValue(true);
    for (const name of WRITES) {
      const response = await call(name);
      expect(response.status, `${name} suspended`).toBe(423);
      expect(await response.json()).toEqual({ error: "community_suspended" });
    }
    for (const name of [...READS, ...MANAGE_READS]) {
      expect((await call(name)).status, `${name} suspended`).toBe(200);
    }
  });

  it("pin 102: view is marked read: it answers 200 and counts when billing is read-only or the community is suspended", async () => {
    billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
    expect((await call("view")).status).toBe(200);
    billing.assertWritable.mockResolvedValue(undefined);
    tenancy.isCommunitySuspended.mockResolvedValue(true);
    expect((await call("view")).status).toBe(200);
    expect(notices.view).toHaveBeenCalledTimes(2);
    expect(notices.view).toHaveBeenCalledWith(
      { orgId: ORG, communityId: COMMUNITY },
      {
        id: ID,
        timeZone: ZONE,
      },
    );
    const view = noticeRoutes(makeDeps()).find((r) => r.pattern === `${BASE}/view`);
    expect(view?.billing).toBe("read");
  });

  it("pin 97: view needs either permission and the entitlement, and its body cannot set views", async () => {
    grant(APPROVE);
    expect((await call("view")).status).toBe(200);
    grant(MANAGE);
    expect((await call("view")).status).toBe(200);
    expect(notices.view).toHaveBeenCalledTimes(2);

    grant();
    notices.view.mockClear();
    expect((await call("view")).status).toBe(403);
    expect(notices.view).not.toHaveBeenCalled();

    grant(MANAGE, APPROVE);
    entitlements.readSnapshot.mockResolvedValue(
      snapshot({ planEntitlements: [], allocations: [] }),
    );
    expect((await call("view")).status).toBe(403);
    expect(notices.view).not.toHaveBeenCalled();

    entitlements.readSnapshot.mockResolvedValue(snapshot());
    expect((await call("view", { ...ONE, views: 100 })).status).toBe(400);
    expect((await call("create", { ...CREATE, views: 100 })).status).toBe(400);
    expect((await call("update", { ...(BODIES.update as object), views: 100 })).status).toBe(400);
    expect(notices.create).not.toHaveBeenCalled();
    expect(notices.update).not.toHaveBeenCalled();
  });

  it("pin 61: a create or update body with an approval, status, author or pin field is 400 and writes nothing", async () => {
    for (const field of [
      "approvalStatus",
      "approved",
      "approvedBy",
      "canApprove",
      "status",
      "authorUserId",
      "pinned",
      "views",
    ]) {
      for (const name of ["create", "update"]) {
        const response = await call(name, { ...(BODIES[name] as object), [field]: "x" });
        expect(response.status, `${name} ${field}`).toBe(400);
        expect(await response.text()).toBe("");
      }
    }
    expect(repositoryCalls()).toBe(0);
    expect(db.appendAuditEvent).not.toHaveBeenCalled();
    expect(usage.recordNoticeUsage).not.toHaveBeenCalled();
  });

  it("pin 66: a body naming an organisation or community id is 400 on every route", async () => {
    for (const name of NAMES) {
      for (const field of ["orgId", "organisationId", "communityId"]) {
        const response = await call(name, { ...(BODIES[name] as object), [field]: ORG });
        expect(response.status, `${name} ${field}`).toBe(400);
      }
    }
    expect(repositoryCalls()).toBe(0);
  });

  it("pin 73: the route refuses a 31-character title, an http link, a bad range, a bad zone, bad ids, a bad page and a long reason", async () => {
    const create = BODIES.create as Record<string, unknown>;
    const cases: [string, Record<string, unknown>][] = [
      ["create", { ...create, title: "x".repeat(31) }],
      ["create", { ...create, link: "http://example.org" }],
      ["create", { ...create, publishDate: "2026-12-12", expiryDate: "2026-12-11" }],
      ["create", { ...create, timeZone: "Not/AZone" }],
      ["list", { communitySlug: SLUG, timeZone: ZONE, page: 0 }],
      ["list", { communitySlug: SLUG, timeZone: ZONE, page: 100_001 }],
      ["delete", { communitySlug: SLUG, ids: Array.from({ length: 101 }, () => ID) }],
      ["delete", { communitySlug: SLUG, ids: [] }],
      ["reject", { ...ONE, expectedUpdatedAt: VERSION, reason: "x".repeat(501) }],
      ["get", { ...ONE, id: "not-a-uuid" }],
      ["export", { communitySlug: SLUG, timeZone: ZONE, status: "draft" }],
    ];
    for (const [name, body] of cases) {
      const response = await call(name, body);
      expect(response.status, `${name} ${JSON.stringify(body).slice(0, 60)}`).toBe(400);
      expect(await response.text()).toBe("");
    }
    expect(repositoryCalls()).toBe(0);
    // The positive controls: the same routes with a valid body answer 200.
    expect((await call("create")).status).toBe(200);
    expect((await call("list", { communitySlug: SLUG, timeZone: ZONE, page: 1 })).status).toBe(200);
    expect((await call("reject")).status).toBe(200);
    expect((await call("delete")).status).toBe(200);
  });

  describe("recent", () => {
    const recentRow = {
      id: ID,
      title: "Parish picnic",
      excerpt: "Bring a plate.",
      createdAt: new Date("2026-12-06T01:00:00.000Z"),
    };

    it("dash pin 12: recent notices accepts either permission and nothing else: manage only, approve only, and bulletins.manage with events.manage are judged", async () => {
      notices.recent.mockResolvedValue([recentRow]);
      // A holder of notices.manage only, and of notices.approve only, is answered.
      grant(MANAGE);
      expect((await call("recent")).status, "manage only").toBe(200);
      grant(APPROVE);
      expect((await call("recent")).status, "approve only").toBe(200);
      grant(MANAGE, APPROVE);
      expect((await call("recent")).status, "both").toBe(200);

      // A holder of bulletins.manage and events.manage only is refused, with a denial row.
      grant("bulletins.manage", "events.manage");
      vi.mocked(db.appendAuditEvent).mockClear();
      const denied = await call("recent");
      expect(denied.status, "bulletins and events").toBe(403);
      expect(await denied.text()).toBe("");
      expect(auditActions()).toEqual(["engagement.permission.denied"]);

      grant();
      expect((await call("recent")).status, "neither").toBe(403);
    });

    it("returns the four dashboard fields and no status, pin or author ID", async () => {
      grant(MANAGE);
      notices.recent.mockResolvedValue([recentRow]);
      const response = await call("recent");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        notices: [
          {
            id: ID,
            title: "Parish picnic",
            excerpt: "Bring a plate.",
            createdAt: "2026-12-06T01:00:00.000Z",
          },
        ],
      });
      // No zone is saved in this test, so the route passes Sydney.
      expect(notices.recent).toHaveBeenCalledWith(
        { orgId: ORG, communityId: COMMUNITY },
        "Australia/Sydney",
      );
    });
  });

  describe("list", () => {
    it("passes the filters, the zone and the page, and returns rows with the author name", async () => {
      people.readLinkedContacts.mockResolvedValue(
        new Map([["person-1", { minor: false, given: "Ada", family: "Testwoman", phone: null }]]),
      );
      db.withAppTransaction.mockImplementation((_sql, _scope, callback) => {
        const tx = vi.fn(async () => [{ user_id: USER, person_id: "person-1" }]);
        return callback(tx as never);
      });
      const response = await call("list", {
        communitySlug: SLUG,
        timeZone: ZONE,
        search: "50%",
        category: "event",
        status: "live",
        page: 2,
      });
      expect(response.status).toBe(200);
      expect(notices.list).toHaveBeenCalledWith(
        { orgId: ORG, communityId: COMMUNITY },
        { timeZone: ZONE, search: "50%", category: "event", status: "live", page: 2 },
      );
      const body = (await response.json()) as ListJson;
      expect(body.notices[0]).toMatchObject({
        id: ID,
        title: TITLE_SENTINEL,
        excerpt: BODY_SENTINEL,
        category: "general",
        priority: "medium",
        status: "live",
        approvalStatus: "approved",
        isActive: true,
        pinned: false,
        publishDate: "2026-12-12",
        expiryDate: "2026-12-31",
        views: 1,
        author: AUTHOR_NAME,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: VERSION,
      });
      expect(body.notices[0]).not.toHaveProperty("html");
      expect(body.notices[0]).not.toHaveProperty("authorUserId");
      expect(body).toMatchObject({ page: 1, pageSize: 25, stats: { total: 1 } });
    });

    it("sends no filter the caller did not send", async () => {
      await call("list");
      expect(notices.list).toHaveBeenCalledWith(
        { orgId: ORG, communityId: COMMUNITY },
        { timeZone: ZONE },
      );
    });

    it("shows a pinned notice as pinned", async () => {
      notices.list.mockResolvedValue({
        notices: [record({ pinnedAt: CLOCK })],
        page: 1,
        pageSize: 25,
        total: 1,
        stats: { total: 1, active: 1, pending: 0, pinned: 1 },
      });
      expect(((await (await call("list")).json()) as ListJson).notices[0]?.pinned).toBe(true);
    });

    it("shows Unknown for an unresolved author and for a minor", async () => {
      db.withAppTransaction.mockImplementation((_sql, _scope, callback) => {
        const tx = vi.fn(async () => [{ user_id: USER, person_id: "person-1" }]);
        return callback(tx as never);
      });
      people.readLinkedContacts.mockResolvedValue(new Map([["person-1", { minor: true }]]));
      expect(((await (await call("list")).json()) as ListJson).notices[0]?.author).toBe("Unknown");
      people.readLinkedContacts.mockResolvedValue(new Map());
      expect(((await (await call("list")).json()) as ListJson).notices[0]?.author).toBe("Unknown");
    });
  });

  describe("single notice reads", () => {
    it("get counts nothing and returns the detail with html, link, approval stamp and reason", async () => {
      notices.get.mockResolvedValue(
        record({ approval: "rejected", approvedBy: null, approvedAt: null, rejectReason: "No." }),
      );
      const response = await call("get");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        id: ID,
        html: `<p>${BODY_SENTINEL}</p>`,
        link: LINK_SENTINEL,
        approvalStatus: "rejected",
        approvedAt: null,
        rejectReason: "No.",
        views: 1,
      });
      expect(notices.get).toHaveBeenCalledWith(
        { orgId: ORG, communityId: COMMUNITY },
        { id: ID, timeZone: ZONE },
      );
      expect(notices.view).not.toHaveBeenCalled();
    });

    it("reads and saves in the community's own time zone when it has saved one, not the browser's", async () => {
      db.withAppTransaction.mockImplementation((_sql, _scope, callback) => {
        const tx = vi.fn(async (strings: TemplateStringsArray) =>
          strings.join("?").includes("community_profiles")
            ? [{ site_title: "Synthetic", time_zone: "Australia/Perth" }]
            : [],
        );
        return callback(tx as never);
      });
      expect((await call("get")).status).toBe(200);
      expect(notices.get).toHaveBeenCalledWith(
        { orgId: ORG, communityId: COMMUNITY },
        { id: ID, timeZone: "Australia/Perth" },
      );
    });

    it("returns the zone it used in the list, or null when none is saved", async () => {
      expect(
        (
          (await (await call("list", { communitySlug: SLUG, timeZone: ZONE })).json()) as {
            timeZone: unknown;
          }
        ).timeZone,
      ).toBeNull();
      db.withAppTransaction.mockImplementation((_sql, _scope, callback) => {
        const tx = vi.fn(async (strings: TemplateStringsArray) =>
          strings.join("?").includes("community_profiles")
            ? [{ site_title: "Synthetic", time_zone: "Australia/Perth" }]
            : [],
        );
        return callback(tx as never);
      });
      const body = (await (await call("list", { communitySlug: SLUG, timeZone: ZONE })).json()) as {
        timeZone: unknown;
      };
      expect(body.timeZone).toBe("Australia/Perth");
    });

    it("view goes through repository view, which adds one view", async () => {
      const response = await call("view");
      expect(response.status).toBe(200);
      expect(notices.view).toHaveBeenCalledWith(
        { orgId: ORG, communityId: COMMUNITY },
        { id: ID, timeZone: ZONE },
      );
      expect(notices.get).not.toHaveBeenCalled();
      expect(((await response.json()) as { views: number }).views).toBe(2);
    });

    it("returns 404 for an unknown notice", async () => {
      notices.get.mockRejectedValue(new NoticesError("not_found"));
      const response = await call("get");
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
    });
  });

  describe("export", () => {
    it("pin 70: asks the repository for every matching row, never a page", async () => {
      const response = await call("export", {
        communitySlug: SLUG,
        timeZone: ZONE,
        search: "x",
        category: "event",
        status: "live",
      });
      expect(response.status).toBe(200);
      expect(notices.listForExport).toHaveBeenCalledWith(
        { orgId: ORG, communityId: COMMUNITY },
        { timeZone: ZONE, search: "x", category: "event", status: "live" },
      );
      expect(notices.list).not.toHaveBeenCalled();
    });

    it("pin 70: a refusal for too many rows answers 422 too_many_rows and no file", async () => {
      notices.listForExport.mockRejectedValue(new NoticesError("too_many_rows"));
      const response = await call("export");
      expect(response.status).toBe(422);
      expect(response.headers.get("content-type")).not.toContain("text/csv");
      expect(await response.json()).toEqual({ error: "too_many_rows" });
    });

    it("pin 98: answers text/csv, private and not stored, with Views after Expiry date and each row's count", async () => {
      notices.listForExport.mockResolvedValue([
        csvRow({ views: 3, expiryDate: "2026-12-31" }),
        csvRow({ title: "=SUM(A1)", views: 0 }),
      ]);
      const response = await call("export");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("content-disposition")).toBe(
        'attachment; filename="notices.csv"',
      );
      const lines = (await response.text()).split("\n");
      expect(lines[0]).toBe(
        '"Title","Category","Priority","Status","Approval","Active","Pinned","Author","Publish date","Expiry date","Views","Link"',
      );
      expect(lines[1]).toContain('"2026-12-31","3",""');
      expect(lines[2]).toContain(`"'=SUM(A1)"`);
      expect(lines[2]).toContain('"No expiry","0",""');
    });

    it("writes the author's name, or Unknown, into the CSV", async () => {
      people.readLinkedContacts.mockResolvedValue(
        new Map([["person-1", { minor: false, given: "Ada", family: "Testwoman", phone: null }]]),
      );
      db.withAppTransaction.mockImplementation((_sql, _scope, callback) => {
        const tx = vi.fn(async () => [{ user_id: USER, person_id: "person-1" }]);
        return callback(tx as never);
      });
      expect(await (await call("export")).text()).toContain(`"${AUTHOR_NAME}"`);
      people.readLinkedContacts.mockResolvedValue(new Map([["person-1", { minor: true }]]));
      const text = await (await call("export")).text();
      expect(text).toContain('"Unknown"');
      expect(text).not.toContain(AUTHOR_NAME);
    });
  });

  describe("writes", () => {
    it("create passes the parsed input and the actor, and returns the detail", async () => {
      const response = await call("create");
      expect(response.status).toBe(200);
      const [scope, input, actor] = notices.create.mock.calls[0] ?? [];
      expect(scope).toEqual({ orgId: ORG, communityId: COMMUNITY });
      expect(input).toEqual({
        title: TITLE_SENTINEL,
        html: `<p>${BODY_SENTINEL}</p>`,
        link: LINK_SENTINEL,
        category: "general",
        priority: "medium",
        publishDate: "2026-12-12",
        expiryDate: "2026-12-31",
        isActive: true,
        timeZone: ZONE,
        announcement: { confirmed: false, pushConfirmed: false, actorKind: "user" },
      });
      expect(actor).toEqual({ userId: USER, canApprove: true });
      expect(await response.json()).toMatchObject({ id: ID, approvalStatus: "approved" });
    });

    it("update passes the id, the version as a Date and the actor", async () => {
      await call("update");
      const [scope, input, actor] = notices.update.mock.calls[0] ?? [];
      expect(scope).toEqual({ orgId: ORG, communityId: COMMUNITY });
      expect(input).toMatchObject({
        id: ID,
        expectedUpdatedAt: new Date(VERSION),
        title: TITLE_SENTINEL,
      });
      expect(actor).toEqual({ userId: USER, canApprove: true });
    });

    it("approve and reject pass the version and the reviewer; reject passes the reason", async () => {
      await call("approve");
      await call("reject");
      expect(notices.approve).toHaveBeenCalledWith(
        { orgId: ORG, communityId: COMMUNITY },
        {
          id: ID,
          expectedUpdatedAt: new Date(VERSION),
          timeZone: ZONE,
          announcement: { confirmed: false, pushConfirmed: false, actorKind: "user" },
        },
        { userId: USER },
        expect.anything(),
      );
      expect(notices.reject).toHaveBeenCalledWith(
        { orgId: ORG, communityId: COMMUNITY },
        {
          id: ID,
          expectedUpdatedAt: new Date(VERSION),
          timeZone: ZONE,
          reason: REASON_SENTINEL,
          announcement: { confirmed: false, actorKind: "user" },
        },
        { userId: USER },
        expect.anything(),
      );
      notices.reject.mockClear();
      await call("reject", { ...ONE, expectedUpdatedAt: VERSION });
      expect(notices.reject.mock.calls[0]?.[1]).toEqual({
        announcement: { confirmed: false, actorKind: "user" },
        id: ID,
        expectedUpdatedAt: new Date(VERSION),
        timeZone: ZONE,
      });
    });

    it("pin, unpin, duplicate and delete pass their input and answer the notice or the count", async () => {
      const pin = await call("pin");
      expect(notices.pin.mock.calls[0]?.slice(0, 2)).toEqual([
        { orgId: ORG, communityId: COMMUNITY },
        { id: ID, timeZone: ZONE },
      ]);
      expect(((await pin.json()) as { pinned: boolean }).pinned).toBe(true);
      await call("unpin");
      expect(notices.unpin.mock.calls[0]?.slice(0, 2)).toEqual([
        { orgId: ORG, communityId: COMMUNITY },
        { id: ID, timeZone: ZONE },
      ]);
      await call("duplicate");
      expect(notices.duplicate.mock.calls[0]?.slice(0, 3)).toEqual([
        { orgId: ORG, communityId: COMMUNITY },
        { id: ID, timeZone: ZONE, announcement: { confirmed: false, actorKind: "user" } },
        { userId: USER, canApprove: true },
      ]);
      const del = await call("delete");
      expect(await del.json()).toEqual({ deleted: 1 });
      expect(notices.deleteMany.mock.calls[0]?.slice(0, 2)).toEqual([
        { orgId: ORG, communityId: COMMUNITY },
        [ID],
      ]);
    });

    it("pin 69: each write audits with its own action name and ids only", async () => {
      for (const name of WRITES) {
        await call(name);
      }
      const calls = db.appendAuditEvent.mock.calls as unknown as [
        unknown,
        Record<string, unknown>,
      ][];
      expect(calls.map(([, event]) => event.action)).toEqual([
        "engagement.notice.saved",
        "engagement.notice.saved",
        "engagement.notice.duplicated",
        "engagement.notice.deleted",
        "engagement.notice.restored",
        "engagement.notice.deleted_now",
        "engagement.notice.approved",
        "engagement.notice.rejected",
        "engagement.notice.pinned",
        "engagement.notice.unpinned",
      ]);
      for (const [, event] of calls) {
        expect(Object.keys(event).sort()).toEqual(
          ["action", "actorId", "actorKind", "purpose", "targetIds"].sort(),
        );
        expect(event.action).toBe(event.purpose);
        expect(event.targetIds).toEqual([ID]);
      }
      const text = JSON.stringify(calls);
      for (const sentinel of [TITLE_SENTINEL, BODY_SENTINEL, LINK_SENTINEL, REASON_SENTINEL]) {
        expect(text).not.toContain(sentinel);
      }
    });

    it("pin 69: a denial is audited, and a missing permission never reaches the repository", async () => {
      grant();
      for (const name of WRITES) {
        expect((await call(name)).status).toBe(403);
      }
      expect(auditActions()).toEqual(WRITES.map(() => "engagement.permission.denied"));
      expect(repositoryCalls()).toBe(0);
    });

    it.each(WRITES)(
      "%s writes its audit event on the repository's own transaction, so a failing audit fails the change",
      async (name) => {
        await call(name);
        expect(db.appendAuditEvent.mock.calls.length).toBe(1);
        expect((db.appendAuditEvent.mock.calls as unknown[][])[0]?.[0]).toBe(TX);

        db.appendAuditEvent.mockRejectedValueOnce(new Error(SECRET_FAILURE));
        const response = await call(name);
        expect(response.status).toBe(500);
        expect(await response.text()).toBe("");
      },
    );

    it("counts usage once for each create, update and duplicate, and for nothing else", async () => {
      for (const name of ["create", "update", "duplicate"]) {
        usage.recordNoticeUsage.mockClear();
        expect((await call(name)).status).toBe(200);
        expect(usage.recordNoticeUsage, name).toHaveBeenCalledTimes(1);
        expect(usage.recordNoticeUsage).toHaveBeenCalledWith(TX, CLOCK);
      }
      usage.recordNoticeUsage.mockClear();
      const others = ["approve", "reject", "pin", "unpin", "delete", "restore", "delete-now"];
      for (const name of [...others, ...READS, ...MANAGE_READS]) {
        expect((await call(name)).status, name).toBe(success(name));
      }
      expect(usage.recordNoticeUsage).not.toHaveBeenCalled();
    });

    it("counts no usage when the write fails, is refused or the audit fails", async () => {
      notices.create.mockRejectedValue(new NoticesError("invalid_input"));
      notices.update.mockRejectedValue(new NoticesError("stale"));
      notices.duplicate.mockRejectedValue(new NoticesError("not_found"));
      for (const name of ["create", "update", "duplicate"]) {
        expect((await call(name)).status).not.toBe(200);
      }
      grant();
      for (const name of ["create", "update", "duplicate"]) {
        expect((await call(name)).status).toBe(403);
      }
      grant(MANAGE, APPROVE);
      notices.create.mockImplementation(async (_s: unknown, _i: unknown, _a: unknown, h?: Hooks) =>
        runHook(h, record()),
      );
      db.appendAuditEvent.mockRejectedValueOnce(new Error("audit down"));
      expect((await call("create")).status).toBe(500);
      expect(usage.recordNoticeUsage).not.toHaveBeenCalled();
    });

    it("pin 67: every repository refusal has one status and one body", async () => {
      const table: [string, number, unknown][] = [
        ["invalid_input", 400, ""],
        ["too_many", 400, ""],
        ["not_found", 404, ""],
        ["stale", 409, { error: "stale" }],
        ["too_many_rows", 422, { error: "too_many_rows" }],
      ];
      for (const [code, status, expected] of table) {
        for (const name of ["update", "approve", "reject", "pin", "delete", "export", "get"]) {
          const method =
            name === "delete"
              ? notices.deleteMany
              : name === "export"
                ? notices.listForExport
                : notices[name as "update" | "approve" | "reject" | "pin" | "get"];
          method.mockRejectedValueOnce(new NoticesError(code as never));
          const response = await call(name);
          expect(response.status, `${name} ${code}`).toBe(status);
          if (expected === "") {
            expect(await response.text(), `${name} ${code}`).toBe("");
          } else {
            expect(await response.json(), `${name} ${code}`).toEqual(expected);
          }
        }
      }
    });

    it("the Deleted list routes answer 409 not_restorable and 400 for a bad cursor", async () => {
      for (const [name, method] of [
        ["restore", notices.restore],
        ["delete-now", notices.deleteNow],
      ] as const) {
        method.mockRejectedValueOnce(new DeletedItemsError("not_restorable"));
        const response = await call(name);
        expect(response.status, name).toBe(409);
        expect(await response.json(), name).toEqual({ error: "not_restorable" });
      }
      notices.listDeleted.mockRejectedValueOnce(new DeletedItemsError("invalid_cursor"));
      const response = await call("deleted/list");
      expect(response.status).toBe(400);
      expect(await response.text()).toBe("");
    });

    it("pin 67: a forced throw answers 500 with an empty body and nothing of the failure is logged", async () => {
      for (const name of NAMES) {
        const named: Partial<Record<string, ReturnType<typeof vi.fn>>> = {
          delete: notices.deleteMany,
          export: notices.listForExport,
          "deleted/list": notices.listDeleted,
          "delete-now": notices.deleteNow,
        };
        const method = named[name] ?? notices[name as keyof typeof notices];
        method.mockRejectedValueOnce(new Error(SECRET_FAILURE));
        const response = await call(name);
        expect(response.status, name).toBe(500);
        expect(await response.text(), name).toBe("");
        expect(response.headers.get("content-type"), name).toBeNull();
      }
      const text = JSON.stringify(logged);
      expect(text).not.toContain("FAILURE-");
      expect(text).not.toContain("db.internal");
      expect(text).not.toContain("select *");
      expect(text).not.toContain("stack");
    });

    it("pin 68: no log line holds a title, description, link, reason or author name", async () => {
      people.readLinkedContacts.mockResolvedValue(
        new Map([["person-1", { minor: false, given: "Ada", family: "Testwoman", phone: null }]]),
      );
      db.withAppTransaction.mockImplementation((_sql, _scope, callback) => {
        const tx = vi.fn(async () => [{ user_id: USER, person_id: "person-1" }]);
        return callback(tx as never);
      });
      for (const name of NAMES) {
        expect((await call(name)).status, name).toBe(success(name));
      }
      // The failure paths too.
      notices.create.mockRejectedValueOnce(new NoticesError("invalid_input"));
      notices.get.mockRejectedValueOnce(new Error(`${TITLE_SENTINEL} ${BODY_SENTINEL}`));
      await call("create");
      await call("get");
      grant();
      await call("update");
      billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
      grant(MANAGE, APPROVE);
      await call("create");
      expect(logged.length).toBeGreaterThan(0);
      const text = JSON.stringify(logged);
      for (const secret of [
        TITLE_SENTINEL,
        BODY_SENTINEL,
        LINK_SENTINEL,
        REASON_SENTINEL,
        AUTHOR_NAME,
        "Testwoman",
      ]) {
        expect(text).not.toContain(secret);
      }
    });
  });
});
