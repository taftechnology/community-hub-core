import { BillingReadOnly } from "@community-hub/billing";
import type { EntitlementSnapshot } from "@community-hub/entitlements-eval";
import { BulletinsError } from "@community-hub/engagement";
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
  return { ...actual, recordBulletinUsage: vi.fn(async () => undefined) };
});

import { bulletinRoutes, type BulletinPorts, type BulletinRouteDeps } from "./bulletin-routes.js";
import type { RouteContext } from "./gate.js";

const API_HOSTNAME = "au.api.example.test";
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const USER = "00000000-0000-4000-8000-000000000002";
const ORG = "00000000-0000-4000-8000-000000000010";
const COMMUNITY = "00000000-0000-4000-8000-000000000020";
const ID = "00000000-0000-4000-8000-000000000050";
const FILE = "00000000-0000-4000-8000-000000000060";
const SLUG = "parish-of-st-mary";
const FIXED_NOW = new Date("2026-12-06T12:00:00Z");
const TOKEN = "valid-token-example";
const BASE = "/v1/engagement/bulletins";
const SECRET_TITLE = "Baptism of Ava Testchild, 4";

const SAVE = {
  communitySlug: SLUG,
  title: "Sunday bulletin",
  kind: "text",
  html: "<p>Hello</p>",
  status: "draft",
  timeZone: "Australia/Sydney",
};
const BODIES: Record<string, unknown> = {
  list: { communitySlug: SLUG },
  recent: { communitySlug: SLUG },
  get: { communitySlug: SLUG, id: ID },
  view: { communitySlug: SLUG, id: ID },
  open: { communitySlug: SLUG, id: ID },
  download: { communitySlug: SLUG, id: ID },
  save: SAVE,
  "set-status": { communitySlug: SLUG, id: ID, status: "published", timeZone: "Australia/Sydney" },
  duplicate: { communitySlug: SLUG, id: ID },
  delete: { communitySlug: SLUG, ids: [ID] },
  "deleted/list": { communitySlug: SLUG },
  restore: { communitySlug: SLUG, id: ID },
  "delete-now": { communitySlug: SLUG, id: ID },
};
const NAMES = Object.keys(BODIES);
const WRITES = ["save", "set-status", "duplicate", "delete", "restore", "delete-now"];

function snapshot(overrides: Partial<EntitlementSnapshot> = {}): EntitlementSnapshot {
  return {
    organisationId: ORG,
    communityId: COMMUNITY,
    region: "au",
    planKey: "standard",
    loadedAt: FIXED_NOW,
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

/** A repository method that runs its onCommitting hook inside "its transaction", as the real one does. */
function committing(make: () => unknown) {
  return async (
    _scope: unknown,
    _input: unknown,
    hooks?: { onCommitting?: (tx: unknown, row: unknown) => Promise<void> },
  ) => {
    const row = make();
    await hooks?.onCommitting?.(TX, row);
    return row;
  };
}

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    title: SECRET_TITLE,
    kind: "text",
    bodyHtml: "<p>x</p>",
    fileId: null,
    status: "draft",
    publishDate: "2026-12-06",
    publishAt: null,
    publishedAt: null,
    hasPublicCopy: false,
    views: 1,
    downloads: 2,
    authorUserId: USER,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date("2026-12-01T00:00:00Z"),
    ...overrides,
  };
}

type ListJson = { bulletins: { author: string }[]; stats: { total: number } };
async function listJson(response: Response): Promise<ListJson> {
  return (await response.json()) as ListJson;
}

describe("bulletin routes", () => {
  const bulletins = {
    recent: vi.fn(),
    list: vi.fn(),
    get: vi.fn(),
    view: vi.fn(),
    open: vi.fn(),
    download: vi.fn(),
    save: vi.fn(),
    setStatus: vi.fn(),
    duplicate: vi.fn(),
    deleteMany: vi.fn(),
    listDeleted: vi.fn(),
    restore: vi.fn(),
    deleteNow: vi.fn(),
    promoteDue: vi.fn(),
  };
  const files = { drainRemovals: vi.fn(), sweepStale: vi.fn() };
  const housekeepingLog = vi.fn();
  const order: string[] = [];

  function ports(): BulletinPorts {
    return { bulletins, files } as unknown as BulletinPorts;
  }

  function makeDeps(overrides: Partial<BulletinRouteDeps> = {}): BulletinRouteDeps {
    return {
      checkout: (_role, run) => run({} as never),
      kms: {} as BulletinRouteDeps["kms"],
      keyArn: "synthetic",
      now: () => FIXED_NOW,
      apiHostname: API_HOSTNAME,
      sendingEnabled: () => true,
      pushSendingEnabled: async () => false,
      log: () => undefined,
      guardLog: () => undefined,
      housekeepingLog,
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
      deps?: BulletinRouteDeps;
    } = {},
  ): Promise<Response> {
    const deps = options.deps ?? makeDeps();
    const pathName = `${BASE}/${name}`;
    const route = bulletinRoutes(deps).find((item) => item.pattern === pathName);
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

  beforeEach(() => {
    vi.clearAllMocks();
    order.length = 0;
    identity.readSession.mockResolvedValue({ userId: USER });
    tenancy.findCommunityBySlug.mockResolvedValue({ id: COMMUNITY, organisationId: ORG });
    entitlements.readSnapshot.mockResolvedValue(snapshot());
    access.holdsPermission.mockResolvedValue(true);
    access.holdsAnyGrant.mockResolvedValue(true);
    billing.assertWritable.mockResolvedValue(undefined);
    people.readLinkedContacts.mockResolvedValue(new Map());
    db.withAppTransaction.mockImplementation((_sql, _scope, callback) =>
      callback(Object.assign(async () => [] as unknown[], {}) as never),
    );
    bulletins.recent.mockResolvedValue([]);
    bulletins.list.mockResolvedValue({
      bulletins: [record()],
      stats: { total: 1, published: 0, draft: 1, views: 1, downloads: 2 },
      pendingRemovals: 0,
    });
    bulletins.get.mockResolvedValue(record());
    bulletins.view.mockResolvedValue(record({ views: 2 }));
    bulletins.open.mockResolvedValue("https://files.example.test/signed-open");
    bulletins.download.mockResolvedValue("https://files.example.test/signed-download");
    bulletins.save.mockImplementation(committing(() => record()));
    bulletins.setStatus.mockImplementation(committing(() => record({ status: "published" })));
    bulletins.duplicate.mockImplementation(committing(() => record()));
    bulletins.deleteMany.mockImplementation(
      async (
        _scope: unknown,
        _ids: unknown,
        hooks?: { onCommitting?: (tx: unknown, ids: string[]) => Promise<void> },
      ) => {
        await hooks?.onCommitting?.(TX, [ID]);
        return 1;
      },
    );
    for (const write of [bulletins.restore, bulletins.deleteNow]) {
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
    bulletins.listDeleted.mockResolvedValue({ items: [], nextCursor: null });
    bulletins.promoteDue.mockImplementation(async () => {
      order.push("promote");
      return 0;
    });
    files.drainRemovals.mockImplementation(async () => {
      order.push("drain");
      return 0;
    });
    files.sweepStale.mockImplementation(async () => {
      order.push("sweep");
      return 0;
    });
  });

  it("registers the thirteen routes, reads and writes marked as such, with no ID or slug in a path", () => {
    const routes = bulletinRoutes(makeDeps());
    expect(routes.map((r) => `${r.method} ${r.pattern}`).sort()).toEqual(
      NAMES.map((n) => `POST ${BASE}/${n}`).sort(),
    );
    for (const route of routes) {
      expect(route.surface).toBe("tenant");
      const name = route.pattern.slice(BASE.length + 1);
      expect(route.billing).toBe(WRITES.includes(name) ? "write" : "read");
      expect(route.pattern).not.toMatch(/[:{}]/);
    }
    expect(routes.find((r) => r.pattern === `${BASE}/save`)?.largeBody).toBe("bulletin");
  });

  it("answers 503 files_unavailable when files are not configured, before any session work", async () => {
    const response = await call("list", undefined, { deps: makeDeps({ ports: undefined }) });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "files_unavailable" });
    expect(identity.readSession).not.toHaveBeenCalled();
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
    });

    it("returns 401 without a bearer token and with an unknown session", async () => {
      expect((await call(name, undefined, { authorization: "" })).status).toBe(401);
      identity.readSession.mockResolvedValue(null);
      expect((await call(name)).status).toBe(401);
    });

    it("returns 403 for an unknown community and for an unentitled one", async () => {
      tenancy.findCommunityBySlug.mockResolvedValue(null);
      expect((await call(name)).status).toBe(403);
      tenancy.findCommunityBySlug.mockResolvedValue({ id: COMMUNITY, organisationId: ORG });
      entitlements.readSnapshot.mockResolvedValue(
        snapshot({ planEntitlements: [], allocations: [] }),
      );
      expect((await call(name)).status).toBe(403);
      expect(bulletins.list).not.toHaveBeenCalled();
      expect(bulletins.save).not.toHaveBeenCalled();
    });

    it("returns 403 without bulletins.manage and audits the denial without a title", async () => {
      access.holdsPermission.mockResolvedValue(false);
      const response = await call(name);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("");
      expect(access.holdsPermission).toHaveBeenCalledWith(
        expect.anything(),
        USER,
        "bulletins.manage",
      );
      expect(db.appendAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "engagement.permission.denied",
          purpose: "engagement.permission.denied",
          actorId: USER,
        }),
      );
      for (const method of Object.values(bulletins)) {
        expect(method).not.toHaveBeenCalled();
      }
      expect(files.drainRemovals).not.toHaveBeenCalled();
    });

    it("rejects with a bad id or an invalid body shape as 400", async () => {
      const bad = { ...(BODIES[name] as Record<string, unknown>) };
      if ("id" in bad) {
        bad.id = "not-a-uuid";
      } else if ("ids" in bad) {
        bad.ids = [];
      } else if ("title" in bad) {
        bad.title = "";
      } else {
        return;
      }
      expect((await call(name, bad)).status).toBe(400);
    });
  });

  it("the Deleted list routes answer 204, 409 not_restorable and 400 for a bad cursor", async () => {
    for (const [name, method] of [
      ["restore", bulletins.restore],
      ["delete-now", bulletins.deleteNow],
    ] as const) {
      expect((await call(name)).status, name).toBe(204);
      method.mockRejectedValueOnce(new DeletedItemsError("not_restorable"));
      const response = await call(name);
      expect(response.status, name).toBe(409);
      expect(await response.json(), name).toEqual({ error: "not_restorable" });
    }
    bulletins.listDeleted.mockRejectedValueOnce(new DeletedItemsError("invalid_cursor"));
    const response = await call("deleted/list");
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
  });

  describe.each(WRITES)("%s billing guard", (name) => {
    it("returns 402 when billing is read-only and does nothing", async () => {
      billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
      expect((await call(name)).status).toBe(402);
      expect(bulletins.save).not.toHaveBeenCalled();
      expect(bulletins.setStatus).not.toHaveBeenCalled();
      expect(bulletins.duplicate).not.toHaveBeenCalled();
      expect(bulletins.deleteMany).not.toHaveBeenCalled();
      expect(bulletins.restore).not.toHaveBeenCalled();
      expect(bulletins.deleteNow).not.toHaveBeenCalled();
    });
  });

  describe("recent", () => {
    const recentRow = {
      id: ID,
      title: SECRET_TITLE,
      publishDate: "2026-12-06",
      views: 3,
      authorUserId: USER,
    };

    it("dash pin 8: recent bulletins needs bulletins.manage: a holder of notices.manage only is refused with a denial row", async () => {
      access.holdsPermission.mockImplementation(
        async (_tx: unknown, _user: string, permission: string) => permission === "notices.manage",
      );
      bulletins.recent.mockResolvedValue([recentRow]);
      const response = await call("recent");
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("");
      expect(access.holdsPermission).toHaveBeenCalledWith(
        expect.anything(),
        USER,
        "bulletins.manage",
      );
      expect(db.appendAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          action: "engagement.permission.denied",
          purpose: "engagement.permission.denied",
          actorId: USER,
        }),
      );
      expect(bulletins.recent).not.toHaveBeenCalled();

      access.holdsPermission.mockResolvedValue(true);
      expect((await call("recent")).status).toBe(200);
    });

    it("dash pin 10: the recent read runs no housekeeping: drain, sweep and promote are never called", async () => {
      bulletins.recent.mockResolvedValue([recentRow]);
      const response = await call("recent");
      expect(response.status).toBe(200);
      expect(files.drainRemovals).not.toHaveBeenCalled();
      expect(files.sweepStale).not.toHaveBeenCalled();
      expect(bulletins.promoteDue).not.toHaveBeenCalled();
      expect(housekeepingLog).not.toHaveBeenCalled();
      expect(bulletins.recent).toHaveBeenCalledWith({ orgId: ORG, communityId: COMMUNITY });
    });

    it("returns the four dashboard fields with the author's name, and no body or author ID", async () => {
      people.readLinkedContacts.mockResolvedValue(
        new Map([["person-1", { minor: false, given: "Ada", family: "Testwoman", phone: null }]]),
      );
      db.withAppTransaction.mockImplementation((_sql, _scope, callback) => {
        const tx = vi.fn(async () => [{ user_id: USER, person_id: "person-1" }]);
        return callback(tx as never);
      });
      bulletins.recent.mockResolvedValue([recentRow]);
      const response = await call("recent");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        bulletins: [
          {
            id: ID,
            title: SECRET_TITLE,
            publishDate: "2026-12-06",
            views: 3,
            author: "Ada Testwoman",
          },
        ],
      });
    });

    it("shows Unknown for an unresolved author and for a minor", async () => {
      bulletins.recent.mockResolvedValue([recentRow]);
      db.withAppTransaction.mockImplementation((_sql, _scope, callback) => {
        const tx = vi.fn(async () => [{ user_id: USER, person_id: "person-1" }]);
        return callback(tx as never);
      });
      people.readLinkedContacts.mockResolvedValue(new Map([["person-1", { minor: true }]]));
      const minor = (await (await call("recent")).json()) as {
        bulletins: { author: string }[];
      };
      expect(minor.bulletins[0]?.author).toBe("Unknown");
      people.readLinkedContacts.mockResolvedValue(new Map());
      const none = (await (await call("recent")).json()) as {
        bulletins: { author: string }[];
      };
      expect(none.bulletins[0]?.author).toBe("Unknown");
    });
  });

  describe("list", () => {
    it("runs drain, sweep and promote before reading, and returns rows with the author name", async () => {
      people.readLinkedContacts.mockResolvedValue(
        new Map([["person-1", { minor: false, given: "Ada", family: "Testwoman", phone: null }]]),
      );
      db.withAppTransaction.mockImplementation((_sql, _scope, callback) => {
        const tx = vi.fn(async () => [{ user_id: USER, person_id: "person-1" }]);
        return callback(tx as never);
      });
      bulletins.list.mockImplementation(async () => {
        order.push("list");
        return {
          bulletins: [record()],
          stats: { total: 1, published: 0, draft: 1, views: 1, downloads: 2 },
          pendingRemovals: 0,
        };
      });
      const response = await call("list");
      expect(response.status).toBe(200);
      expect(order).toEqual(["drain", "sweep", "promote", "list"]);
      const body = await listJson(response);
      expect(body.bulletins[0]).toMatchObject({
        id: ID,
        title: SECRET_TITLE,
        author: "Ada Testwoman",
        createdAt: "2026-12-01T00:00:00.000Z",
      });
      expect(body.stats.total).toBe(1);
    });

    it("shows Unknown for an unresolved author and for a minor", async () => {
      db.withAppTransaction.mockImplementation((_sql, _scope, callback) => {
        const tx = vi.fn(async () => [{ user_id: USER, person_id: "person-1" }]);
        return callback(tx as never);
      });
      people.readLinkedContacts.mockResolvedValue(new Map([["person-1", { minor: true }]]));
      expect((await listJson(await call("list"))).bulletins[0]?.author).toBe("Unknown");
      people.readLinkedContacts.mockResolvedValue(new Map());
      expect((await listJson(await call("list"))).bulletins[0]?.author).toBe("Unknown");
    });

    it.each(["drain", "sweep", "promote"])(
      "still answers 200 with the rows when %s fails, logging only the error class",
      async (step) => {
        const failure = new Error(`private title ${SECRET_TITLE}`);
        failure.name = "StoreTimeout";
        if (step === "drain") {
          files.drainRemovals.mockRejectedValue(failure);
        } else if (step === "sweep") {
          files.sweepStale.mockRejectedValue(failure);
        } else {
          bulletins.promoteDue.mockRejectedValue(failure);
        }
        const response = await call("list");
        expect(response.status).toBe(200);
        expect((await listJson(response)).bulletins).toHaveLength(1);
        expect(bulletins.list).toHaveBeenCalledTimes(1);
        expect(housekeepingLog).toHaveBeenCalledTimes(1);
        const logged = JSON.stringify(housekeepingLog.mock.calls);
        expect(logged).toContain("StoreTimeout");
        expect(logged).not.toContain(SECRET_TITLE);
        // The other two steps still ran.
        expect(files.drainRemovals).toHaveBeenCalled();
        expect(files.sweepStale).toHaveBeenCalled();
        expect(bulletins.promoteDue).toHaveBeenCalled();
      },
    );

    it.each([
      [
        "read-only",
        () => billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only")),
      ],
      ["suspended", () => tenancy.isCommunitySuspended.mockResolvedValueOnce(true)],
    ])("leaves due bulletins waiting in a %s community, and logs nothing", async (_name, stop) => {
      stop();
      const response = await call("list");
      expect(response.status).toBe(200);
      expect(order).toEqual(["drain", "sweep"]);
      expect(bulletins.list).toHaveBeenCalledTimes(1);
      expect(bulletins.promoteDue).not.toHaveBeenCalled();
      expect(housekeepingLog).not.toHaveBeenCalled();
    });

    it("still answers when it can't tell whether the community can write", async () => {
      const failure = new Error(`private ${SECRET_TITLE}`);
      failure.name = "StoreTimeout";
      billing.assertWritable.mockRejectedValue(failure);
      const response = await call("list");
      expect(response.status).toBe(200);
      expect(bulletins.promoteDue).not.toHaveBeenCalled();
      expect(housekeepingLog.mock.calls).toEqual([
        [{ step: "promote", errorClass: "StoreTimeout" }],
      ]);
    });
  });

  describe("single bulletin reads", () => {
    it("get counts nothing and returns the detail with html and file id", async () => {
      bulletins.get.mockResolvedValue(record({ fileId: FILE }));
      const response = await call("get");
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id: ID, html: "<p>x</p>", fileId: FILE });
      expect(bulletins.view).not.toHaveBeenCalled();
      expect(bulletins.download).not.toHaveBeenCalled();
    });

    it("view goes through repository view, which adds one view", async () => {
      const response = await call("view");
      expect(response.status).toBe(200);
      expect(bulletins.view).toHaveBeenCalledWith({ orgId: ORG, communityId: COMMUNITY }, ID);
      expect(((await response.json()) as { views: number }).views).toBe(2);
    });

    it("open returns the link and counts nothing; download returns the link and counts one", async () => {
      const open = await call("open");
      expect(await open.json()).toEqual({ url: "https://files.example.test/signed-open" });
      expect(bulletins.open).toHaveBeenCalledWith({ orgId: ORG, communityId: COMMUNITY }, ID);
      expect(bulletins.download).not.toHaveBeenCalled();
      const download = await call("download");
      expect(await download.json()).toEqual({ url: "https://files.example.test/signed-download" });
      expect(bulletins.download).toHaveBeenCalledTimes(1);
    });

    it("returns 404 for an unknown bulletin", async () => {
      bulletins.get.mockRejectedValue(new BulletinsError("not_found"));
      expect((await call("get")).status).toBe(404);
    });
  });

  describe("writes", () => {
    it("save passes the parsed input and the actor, audits the ID only, and returns the detail", async () => {
      const response = await call("save", {
        ...SAVE,
        kind: "pdf",
        fileId: FILE,
        html: undefined,
        status: "publish",
        publishAt: "2026-12-07T00:00:00.000Z",
      });
      expect(response.status).toBe(200);
      const [scope, input] = bulletins.save.mock.calls[0] ?? [];
      expect(scope).toEqual({ orgId: ORG, communityId: COMMUNITY });
      expect(input).toMatchObject({
        title: "Sunday bulletin",
        kind: "pdf",
        fileId: FILE,
        status: "publish",
        publishAt: new Date("2026-12-07T00:00:00.000Z"),
        publishDate: null,
        timeZone: "Australia/Sydney",
        actorUserId: USER,
      });
      expect(db.appendAuditEvent).toHaveBeenCalledWith(expect.anything(), {
        actorKind: "user",
        actorId: USER,
        action: "engagement.bulletin.saved",
        purpose: "engagement.bulletin.saved",
        targetIds: [ID],
      });
    });

    it("set-status, duplicate and delete audit with their own action names and IDs only", async () => {
      await call("set-status");
      await call("duplicate");
      const del = await call("delete");
      expect(await del.json()).toEqual({ deleted: 1 });
      const calls = db.appendAuditEvent.mock.calls as unknown as [
        unknown,
        Record<string, unknown>,
      ][];
      expect(calls.map(([, event]) => event.action)).toEqual([
        "engagement.bulletin.status_changed",
        "engagement.bulletin.duplicated",
        "engagement.bulletin.deleted",
      ]);
      for (const [, event] of calls) {
        expect(Object.keys(event).sort()).toEqual(
          ["action", "actorId", "actorKind", "purpose", "targetIds"].sort(),
        );
        expect(event.action).toBe(event.purpose);
        expect(JSON.stringify(event)).not.toContain(SECRET_TITLE);
        expect(JSON.stringify(event)).not.toContain("Sunday");
      }
    });

    it.each(WRITES)(
      "%s writes its audit event on the repository's own transaction, so a failing audit fails the change",
      async (name) => {
        await call(name);
        expect(db.appendAuditEvent.mock.calls.length).toBe(1);
        expect((db.appendAuditEvent.mock.calls as unknown[][])[0]?.[0]).toBe(TX);

        db.appendAuditEvent.mockRejectedValueOnce(new Error("audit down"));
        const response = await call(name);
        expect(response.status).toBe(500);
        expect(await response.text()).toBe("");
      },
    );

    it("no audit event ever contains a bulletin title", async () => {
      for (const name of WRITES) {
        await call(name);
      }
      expect(JSON.stringify(db.appendAuditEvent.mock.calls)).not.toContain(SECRET_TITLE);
      expect(JSON.stringify(db.appendAuditEvent.mock.calls)).not.toContain("Sunday bulletin");
    });

    it.each([
      ["invalid_input", 400, null],
      ["too_many", 400, null],
      ["not_found", 404, null],
      ["file_invalid", 422, "file_invalid"],
      ["file_in_use", 409, "file_in_use"],
      ["public_copy_failed", 502, "public_copy_failed"],
      ["store_failed", 502, "files_failed"],
    ] as const)("maps a %s refusal to %i", async (code, status, error) => {
      bulletins.save.mockRejectedValue(new BulletinsError(code));
      const response = await call("save");
      expect(response.status).toBe(status);
      if (error === null) {
        expect(await response.text()).toBe("");
      } else {
        expect(await response.json()).toEqual({ error });
      }
      expect(db.appendAuditEvent).not.toHaveBeenCalled();
    });

    it("returns 500 for an unexpected failure with no detail", async () => {
      bulletins.deleteMany.mockRejectedValue(new Error(SECRET_TITLE));
      const response = await call("delete");
      expect(response.status).toBe(500);
      expect(await response.text()).toBe("");
    });

    it("refuses 101 ids with 400 before touching the repository", async () => {
      const ids = Array.from({ length: 101 }, () => ID);
      expect((await call("delete", { communitySlug: SLUG, ids })).status).toBe(400);
      expect(bulletins.deleteMany).not.toHaveBeenCalled();
    });

    it("does not run housekeeping for writes", async () => {
      await call("save");
      expect(files.drainRemovals).not.toHaveBeenCalled();
      expect(bulletins.promoteDue).not.toHaveBeenCalled();
    });
  });
});
