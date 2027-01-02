import { BillingReadOnly } from "@community-hub/billing";
import type { EntitlementSnapshot } from "@community-hub/entitlements-eval";
import { EventsError } from "@community-hub/engagement";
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
const usage = vi.hoisted(() => ({ recordEventUsage: vi.fn(async () => undefined) }));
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
const communications = vi.hoisted(() => ({ stopEventMessages: vi.fn() }));
vi.mock("@community-hub/communications", async () => {
  const actual = await vi.importActual<typeof import("@community-hub/communications")>(
    "@community-hub/communications",
  );
  return { ...actual, stopEventMessages: communications.stopEventMessages };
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
  return { ...actual, recordEventUsage: usage.recordEventUsage };
});

import { eventRoutes, type EventPorts, type EventRouteDeps } from "./event-routes.js";
import type { RouteContext } from "./gate.js";

const API_HOSTNAME = "au.api.example.test";
const REQUEST_ID = "77777777-7777-4777-8777-777777777777";
const USER = "00000000-0000-4000-8000-000000000002";
const ORG = "00000000-0000-4000-8000-000000000010";
const COMMUNITY = "00000000-0000-4000-8000-000000000020";
const ID = "00000000-0000-4000-8000-000000000050";
const PERSON_ID = "00000000-0000-4000-8000-000000000060";
const RSVP_ID = "00000000-0000-4000-8000-000000000070";
const SLUG = "parish-of-st-mary";
const CLOCK = new Date("2026-12-12T02:00:00Z");
const TOKEN = "valid-token-example";
const BASE = "/v1/engagement/events";
const ZONE = "Australia/Sydney";
const VERSION = "2026-12-12T01:00:00.000Z";

const MANAGE = "events.manage";
const PEOPLE_VIEW = "people.view";

// Sentinels: none may reach a log line or an audit event. Each is split so no scanner matches it.
const TITLE_SENTINEL = "EVENT-TITLE-" + "SENTINEL";
const DESC_SENTINEL = "EVENT-DESC-" + "SENTINEL";
const LINK_SENTINEL = "https://example.org/" + "EVENT-LINK-" + "SENTINEL";
const AUTHOR_NAME = "Ada Testwoman";
const CONTACT_NAME = "Sam Example";
const CONTACT_EMAIL = "sam-sentinel" + "@example.test";
const CONTACT_PHONE = "0491 570 " + "156";
const SECRET_FAILURE = "FAILURE-" + "SECRET host db.internal select * from app.events";

const CREATE = {
  communitySlug: SLUG,
  timeZone: ZONE,
  title: TITLE_SENTINEL,
  description: DESC_SENTINEL,
  categories: ["Community", "Social"],
  tags: ["outdoor"],
  startDate: "2026-12-20",
  startTime: "11:30",
  endDate: "2026-12-20",
  endTime: "14:30",
  locationType: "physical" as const,
  address: "12 Church St",
  city: "Sydney",
  state: "NSW",
  postcode: "2000",
  capacity: 120,
  requireRsvp: true,
  externalTicketingUrl: LINK_SENTINEL,
  videoUrl: LINK_SENTINEL,
  action: "publish" as const,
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
  unpublish: { ...ONE, expectedUpdatedAt: VERSION },
  duplicate: ONE,
  delete: { communitySlug: SLUG, id: ID },
  "rsvps/list": { communitySlug: SLUG, timeZone: ZONE, eventId: ID },
  "rsvps/export": { communitySlug: SLUG, timeZone: ZONE, eventId: ID },
  "rsvps/add": { communitySlug: SLUG, eventId: ID, personId: PERSON_ID, status: "attending" },
  "rsvps/delete": { communitySlug: SLUG, eventId: ID, rsvpId: RSVP_ID },
  "deleted/list": { communitySlug: SLUG },
  restore: { communitySlug: SLUG, id: ID },
  "delete-now": { communitySlug: SLUG, id: ID },
};
const NAMES = Object.keys(BODIES);
const READS = [
  "list",
  "recent",
  "get",
  "view",
  "export",
  "rsvps/list",
  "rsvps/export",
  "deleted/list",
];
const WRITES = [
  "create",
  "update",
  "unpublish",
  "duplicate",
  "delete",
  "rsvps/add",
  "rsvps/delete",
  "restore",
  "delete-now",
];
/** Restore and Delete now answer with nothing in it. */
const success = (name: string): number => (name === "restore" || name === "delete-now" ? 204 : 200);
const RSVP_ROUTES = ["rsvps/list", "rsvps/export", "rsvps/add", "rsvps/delete"];
const TIMEZONE_ROUTES = [
  "list",
  "get",
  "view",
  "export",
  "create",
  "update",
  "unpublish",
  "duplicate",
  "rsvps/list",
  "rsvps/export",
];

function snapshot(
  keys: readonly string[] = ["module.engagement", "people.directory"],
): EntitlementSnapshot {
  return {
    organisationId: ORG,
    communityId: COMMUNITY,
    region: "au",
    planKey: "standard",
    loadedAt: CLOCK,
    planEntitlements: keys.map((key) => ({ key, limit: null })),
    addOnEntitlements: [],
    allocations: [...keys],
    toggles: [],
    overrides: [],
    flags: [],
  };
}

const TX = { marker: "the repository transaction" };

type Hooks = { onCommitting?: (tx: unknown, ...rows: unknown[]) => Promise<void> };

async function runHook(hooks: Hooks | undefined, row: unknown): Promise<unknown> {
  await hooks?.onCommitting?.(TX, row);
  return row;
}

function record(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    title: TITLE_SENTINEL,
    description: DESC_SENTINEL,
    categories: ["Community", "Social"],
    tags: ["outdoor"],
    status: "published" as const,
    lifecycle: "upcoming" as const,
    startDate: "2026-12-20",
    startTime: "11:30",
    endDate: "2026-12-20",
    endTime: "14:30",
    locationType: "physical" as const,
    address: "12 Church St",
    city: "Sydney",
    state: "NSW",
    postcode: "2000",
    onlinePlatform: null,
    meetingLink: null,
    capacity: 120,
    requireRsvp: true,
    externalTicketingUrl: LINK_SENTINEL,
    videoUrl: LINK_SENTINEL,
    publishAt: new Date("2026-12-12T00:00:00Z"),
    seatsTaken: 2,
    rsvpTotal: 3,
    views: 1,
    authorUserId: USER,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    updatedAt: new Date(VERSION),
    banner: null,
    gallery: [],
    ...overrides,
  };
}

function eventCsvRow(overrides: Record<string, unknown> = {}) {
  return {
    title: TITLE_SENTINEL,
    categories: ["Community"],
    status: "published" as const,
    startDate: "2026-12-20",
    startTime: "11:30",
    endDate: "2026-12-20",
    endTime: "14:30",
    locationType: "physical" as const,
    address: "12 Church St",
    onlinePlatform: null,
    seatsTaken: 2,
    capacity: 120,
    authorUserId: USER,
    ...overrides,
  };
}

function rsvpRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: RSVP_ID,
    kind: "contact" as const,
    name: CONTACT_NAME,
    email: CONTACT_EMAIL,
    phone: CONTACT_PHONE,
    status: "attending" as const,
    appliedAt: "2026-12-12",
    source: "staff" as const,
    ...overrides,
  };
}

function rsvpCsvRow(overrides: Record<string, unknown> = {}) {
  return {
    kind: "contact" as const,
    name: CONTACT_NAME,
    appliedAt: "2026-12-12",
    phone: CONTACT_PHONE,
    email: CONTACT_EMAIL,
    status: "attending" as const,
    ...overrides,
  };
}

describe("event routes", () => {
  const events = {
    list: vi.fn(),
    recent: vi.fn(),
    listForExport: vi.fn(),
    get: vi.fn(),
    view: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    unpublish: vi.fn(),
    duplicate: vi.fn(),
    delete: vi.fn(),
    listRsvps: vi.fn(),
    listRsvpsForExport: vi.fn(),
    addRsvp: vi.fn(),
    deleteRsvp: vi.fn(),
    listDeleted: vi.fn(),
    restore: vi.fn(),
    deleteNow: vi.fn(),
  };
  const logged: unknown[] = [];
  let held = new Set<string>();

  function grant(...permissions: string[]): void {
    held = new Set(permissions);
  }

  function ports(): EventPorts {
    return { events } as unknown as EventPorts;
  }

  function makeDeps(overrides: Partial<EventRouteDeps> = {}): EventRouteDeps {
    return {
      checkout: (_role, run) => run({} as never),
      kms: {} as EventRouteDeps["kms"],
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
      deps?: EventRouteDeps;
    } = {},
  ): Promise<Response> {
    const deps = options.deps ?? makeDeps();
    const pathName = `${BASE}/${name}`;
    const route = eventRoutes(deps).find((item) => item.pattern === pathName);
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
    return Object.values(events).reduce((sum, fn) => sum + fn.mock.calls.length, 0);
  }

  function auditActions(): string[] {
    return (db.appendAuditEvent.mock.calls as unknown as [unknown, { action: string }][]).map(
      ([, event]) => event.action,
    );
  }

  beforeEach(() => {
    vi.clearAllMocks();
    logged.length = 0;
    grant(MANAGE, PEOPLE_VIEW);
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
    events.list.mockResolvedValue({
      events: [record()],
      page: 1,
      pageSize: 25,
      total: 1,
      stats: { total: 1, upcoming: 1, draft: 0, completed: 0 },
      categories: ["Community"],
    });
    events.listForExport.mockResolvedValue([eventCsvRow()]);
    events.recent.mockResolvedValue({ activeCount: 0, startingThisMonth: 0, events: [] });
    events.get.mockResolvedValue(record());
    events.view.mockResolvedValue(record({ views: 2 }));
    events.create.mockImplementation(async (_s: unknown, _i: unknown, _a: unknown, h?: Hooks) =>
      runHook(h, record()),
    );
    events.update.mockImplementation(async (_s: unknown, _i: unknown, h?: Hooks) =>
      runHook(h, record()),
    );
    events.unpublish.mockImplementation(async (_s: unknown, _i: unknown, h?: Hooks) =>
      runHook(h, record({ status: "draft", lifecycle: null, publishAt: null })),
    );
    events.duplicate.mockImplementation(async (_s: unknown, _i: unknown, _a: unknown, h?: Hooks) =>
      runHook(h, record({ status: "draft", lifecycle: null, publishAt: null, views: 0 })),
    );
    events.delete.mockImplementation(async (_s: unknown, _i: unknown, h?: Hooks) => {
      await h?.onCommitting?.(TX, ID, []);
      return { deleted: 1 as const };
    });
    for (const write of [events.restore, events.deleteNow]) {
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
    events.listDeleted.mockResolvedValue({ items: [], nextCursor: null });
    events.listRsvps.mockImplementation(async (_s: unknown, _q: unknown, h?: Hooks) =>
      runHook(h, {
        event: record(),
        stats: { total: 1, attending: 1, pending: 0, maybe: 0, declined: 0, seatsLeft: 119 },
        rsvps: [rsvpRecord()],
        page: 1,
        pageSize: 50,
        total: 1,
      }),
    );
    events.listRsvpsForExport.mockImplementation(async (_s: unknown, _q: unknown, h?: Hooks) =>
      runHook(h, [rsvpCsvRow()]),
    );
    events.addRsvp.mockImplementation(async (_s: unknown, _i: unknown, _a: unknown, h?: Hooks) =>
      runHook(h, rsvpRecord({ email: null, phone: null })),
    );
    events.deleteRsvp.mockImplementation(async (_s: unknown, _i: unknown, h?: Hooks) => {
      await h?.onCommitting?.(TX, RSVP_ID);
      // The repository returns the person and source too; the route must not pass them on.
      return { deleted: 1 as const, personId: PERSON_ID, source: "staff" as const };
    });
  });

  it("registers the seventeen routes as tenant POSTs with read/write billing marks and no IDs in paths", () => {
    const routes = eventRoutes(makeDeps());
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

    it("returns 400 for an extra key, no slug, or malformed JSON", async () => {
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

  it("pin 85: every route needs events.manage and audits a denial (positive control first)", async () => {
    for (const name of NAMES) {
      grant(MANAGE, PEOPLE_VIEW);
      expect((await call(name)).status, `${name} positive control`).toBe(success(name));

      grant(PEOPLE_VIEW);
      vi.mocked(db.appendAuditEvent).mockClear();
      const denied = await call(name);
      expect(denied.status, `${name} without events.manage`).toBe(403);
      expect(await denied.text(), `${name} body`).toBe("");
      expect(auditActions(), `${name} audit`).toEqual(["engagement.permission.denied"]);

      grant();
      expect((await call(name)).status, `${name} neither`).toBe(403);
    }
    expect(events.create).toHaveBeenCalledTimes(1);
    expect(events.listRsvps).toHaveBeenCalledTimes(1);
  });

  it("pin 86: the four RSVP routes require people.view as well as events.manage so content_editor gets 403 with a denial row", async () => {
    for (const name of RSVP_ROUTES) {
      grant(MANAGE, PEOPLE_VIEW);
      expect((await call(name)).status, `${name} manager`).toBe(200);

      grant(MANAGE);
      vi.mocked(db.appendAuditEvent).mockClear();
      const denied = await call(name);
      expect(denied.status, `${name} content_editor`).toBe(403);
      expect(await denied.text(), `${name} empty`).toBe("");
      expect(auditActions(), `${name} audit`).toEqual(["engagement.permission.denied"]);
    }
    for (const name of ["list", "get", "create"]) {
      grant(MANAGE);
      expect((await call(name)).status, `${name} content_editor allowed`).toBe(200);
    }
    expect(events.listRsvps).toHaveBeenCalledTimes(1);
    expect(events.listRsvpsForExport).toHaveBeenCalledTimes(1);
    expect(events.addRsvp).toHaveBeenCalledTimes(1);
    expect(events.deleteRsvp).toHaveBeenCalledTimes(1);
  });

  it("the delete route passes the caller as the actor and answers exactly { deleted: 1 }", async () => {
    const response = await call("rsvps/delete");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: 1 });
    expect(events.deleteRsvp).toHaveBeenCalledTimes(1);
    expect(vi.mocked(events.deleteRsvp).mock.calls[0]![1]).toEqual({
      eventId: ID,
      rsvpId: RSVP_ID,
      actorUserId: USER,
    });
  });

  it("pin 87: the four RSVP routes require the people.directory entitlement checked before permission", async () => {
    entitlements.readSnapshot.mockResolvedValue(
      snapshot(["module.engagement", "people.directory"]),
    );
    for (const name of RSVP_ROUTES) {
      expect((await call(name)).status, `${name} positive control`).toBe(200);
    }

    entitlements.readSnapshot.mockResolvedValue(snapshot(["module.engagement"]));
    expect((await call("list")).status).toBe(200);

    for (const name of RSVP_ROUTES) {
      access.holdsPermission.mockClear();
      db.appendAuditEvent.mockClear();
      const response = await call(name);
      expect(response.status, name).toBe(403);
      expect(await response.text(), name).toBe("");
      expect(access.holdsPermission, name).not.toHaveBeenCalled();
      expect(db.appendAuditEvent, name).not.toHaveBeenCalled();
    }
    expect(events.listRsvps).toHaveBeenCalledTimes(1);
    expect(events.listRsvpsForExport).toHaveBeenCalledTimes(1);
    expect(events.addRsvp).toHaveBeenCalledTimes(1);
    expect(events.deleteRsvp).toHaveBeenCalledTimes(1);
  });

  it("pin 88: entitlement module.engagement is checked before permission with no denial audit row", async () => {
    for (const name of NAMES) {
      expect((await call(name)).status, `${name} positive control`).toBe(success(name));
    }
    const callsAfterControls = repositoryCalls();

    entitlements.readSnapshot.mockResolvedValue(snapshot(["people.directory"]));
    for (const name of NAMES) {
      access.holdsPermission.mockClear();
      db.appendAuditEvent.mockClear();
      const response = await call(name);
      expect(response.status, name).toBe(403);
      expect(await response.text(), name).toBe("");
      expect(access.holdsPermission, name).not.toHaveBeenCalled();
      expect(db.appendAuditEvent, name).not.toHaveBeenCalled();
    }
    expect(repositoryCalls()).toBe(callsAfterControls);
  });

  it("pin 89: writes answer 402 when billing is read-only and 423 when suspended while reads and view answer 200 and view counts", async () => {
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
    for (const name of READS) {
      expect((await call(name)).status, `${name} read-only`).toBe(200);
    }
    expect(repositoryCalls()).toBe(callsAfterControls + READS.length);

    billing.assertWritable.mockResolvedValue(undefined);
    tenancy.isCommunitySuspended.mockResolvedValue(true);
    for (const name of WRITES) {
      const response = await call(name);
      expect(response.status, `${name} suspended`).toBe(423);
      expect(await response.json()).toEqual({ error: "community_suspended" });
    }
    for (const name of READS) {
      expect((await call(name)).status, `${name} suspended`).toBe(200);
    }
    expect(events.view).toHaveBeenCalledTimes(2);
    const viewRoute = eventRoutes(makeDeps()).find((r) => r.pattern === `${BASE}/view`);
    expect(viewRoute?.billing).toBe("read");
  });

  it("pin 91: bodies are strict and reject forged status, author, views, org, community, image, price or guest fields", async () => {
    expect((await call("create")).status).toBe(200);
    expect((await call("rsvps/add")).status).toBe(200);
    const callsAfterControls = repositoryCalls();

    for (const field of [
      "status",
      "authorUserId",
      "author",
      "organiser",
      "views",
      "orgId",
      "organisationId",
      "communityId",
      "price",
      "ticketType",
      "currency",
      "image",
      "bannerUrl",
      "recipients",
    ]) {
      for (const name of ["create", "update"]) {
        const res = await call(name, { ...(BODIES[name] as object), [field]: "x" });
        expect(res.status, `${name} ${field}`).toBe(400);
        expect(await res.text(), `${name} ${field}`).toBe("");
      }
    }
    expect((await call("create", { ...CREATE, id: ID })).status).toBe(400);
    expect(
      (await call("rsvps/add", { ...(BODIES["rsvps/add"] as object), guest: { name: "Guest" } }))
        .status,
    ).toBe(400);
    expect(
      (await call("rsvps/add", { ...(BODIES["rsvps/add"] as object), timeZone: ZONE })).status,
    ).toBe(400);
    for (const name of NAMES) {
      for (const field of ["orgId", "organisationId", "communityId", "extra"]) {
        expect((await call(name, { ...(BODIES[name] as object), [field]: ORG })).status, name).toBe(
          400,
        );
      }
    }
    expect(repositoryCalls()).toBe(callsAfterControls);
  });

  it("pin 92: every refusal and forced throw has one body per status with no message, SQL, host or stack", async () => {
    const table: [string, number, unknown][] = [
      ["invalid_input", 400, ""],
      ["not_found", 404, ""],
      ["stale", 409, { error: "stale" }],
      ["full", 409, { error: "full" }],
      ["duplicate", 409, { error: "duplicate" }],
      ["not_open", 409, { error: "not_open" }],
      ["limit", 409, { error: "limit" }],
      ["capacity_below_seats", 409, { error: "capacity_below_seats" }],
      ["too_many_rows", 422, { error: "too_many_rows" }],
    ];
    for (const [code, status, expected] of table) {
      const target =
        code === "too_many_rows"
          ? { route: "export", fn: events.listForExport }
          : ["full", "duplicate", "not_open", "limit"].includes(code)
            ? { route: "rsvps/add", fn: events.addRsvp }
            : { route: "update", fn: events.update };
      target.fn.mockRejectedValueOnce(new EventsError(code as never));
      const response = await call(target.route);
      expect(response.status, `${target.route} ${code}`).toBe(status);
      if (expected === "") {
        expect(await response.text(), `${target.route} ${code}`).toBe("");
      } else {
        expect(await response.json(), `${target.route} ${code}`).toEqual(expected);
      }
    }

    const methodMap: Record<string, ReturnType<typeof vi.fn>> = {
      list: events.list,
      recent: events.recent,
      get: events.get,
      view: events.view,
      export: events.listForExport,
      create: events.create,
      update: events.update,
      unpublish: events.unpublish,
      duplicate: events.duplicate,
      delete: events.delete,
      "rsvps/list": events.listRsvps,
      "rsvps/export": events.listRsvpsForExport,
      "rsvps/add": events.addRsvp,
      "rsvps/delete": events.deleteRsvp,
      "deleted/list": events.listDeleted,
      restore: events.restore,
      "delete-now": events.deleteNow,
    };
    for (const name of NAMES) {
      methodMap[name]!.mockRejectedValueOnce(new Error(SECRET_FAILURE));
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

  it("pin 93: logs carry no event title, contact name, email, phone, link or organiser name", async () => {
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
    events.create.mockRejectedValueOnce(new EventsError("invalid_input"));
    events.get.mockRejectedValueOnce(new Error(`${TITLE_SENTINEL} ${CONTACT_NAME}`));
    await call("create");
    await call("get");
    grant();
    await call("update");
    billing.assertWritable.mockRejectedValue(new BillingReadOnly("read_only"));
    grant(MANAGE, PEOPLE_VIEW);
    await call("rsvps/add");

    expect(logged.length).toBeGreaterThan(0);
    const text = JSON.stringify(logged);
    for (const secret of [
      TITLE_SENTINEL,
      DESC_SENTINEL,
      LINK_SENTINEL,
      AUTHOR_NAME,
      "Testwoman",
      CONTACT_NAME,
      CONTACT_EMAIL,
      CONTACT_PHONE,
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("pin 94: audit rows hold ids only, cover writes, denials, non-empty report reads and report exports, and skip empty report reads", async () => {
    for (const name of [
      "create",
      "update",
      "unpublish",
      "duplicate",
      "delete",
      "rsvps/list",
      "rsvps/export",
      "rsvps/add",
      "rsvps/delete",
      "restore",
      "delete-now",
    ]) {
      expect((await call(name)).status, name).toBe(success(name));
    }
    const calls = db.appendAuditEvent.mock.calls as unknown as [unknown, Record<string, unknown>][];
    expect(calls.map(([, event]) => event.action)).toEqual([
      "engagement.event.saved",
      "engagement.event.saved",
      "engagement.event.unpublished",
      "engagement.event.duplicated",
      "engagement.event.deleted",
      "engagement.event.rsvps_listed",
      "engagement.event.rsvps_exported",
      "engagement.event.rsvp_added",
      "engagement.event.rsvp_deleted",
      "engagement.event.restored",
      "engagement.event.deleted_now",
    ]);
    for (const [txArg, event] of calls) {
      expect(txArg).toBe(TX);
      expect(Object.keys(event).sort()).toEqual(
        ["action", "actorId", "actorKind", "purpose", "targetIds"].sort(),
      );
      expect(event.action).toBe(event.purpose);
      const targets = event.targetIds as string[];
      expect(targets.length).toBeGreaterThan(0);
      for (const target of targets) {
        expect(target).toMatch(/^[0-9a-f-]{36}$/i);
      }
    }
    const serialized = JSON.stringify(calls);
    for (const secret of [
      TITLE_SENTINEL,
      DESC_SENTINEL,
      LINK_SENTINEL,
      CONTACT_NAME,
      CONTACT_EMAIL,
      CONTACT_PHONE,
    ]) {
      expect(serialized).not.toContain(secret);
    }

    // Empty report page writes no rsvps_listed row
    db.appendAuditEvent.mockClear();
    events.listRsvps.mockImplementationOnce(async (_s: unknown, _q: unknown, h?: Hooks) =>
      runHook(h, {
        event: record(),
        stats: { total: 0, attending: 0, pending: 0, maybe: 0, declined: 0, seatsLeft: 120 },
        rsvps: [],
        page: 1,
        pageSize: 50,
        total: 0,
      }),
    );
    expect((await call("rsvps/list")).status).toBe(200);
    expect(db.appendAuditEvent).not.toHaveBeenCalled();

    // Denial writes one denial row
    grant();
    expect((await call("list")).status).toBe(403);
    expect(auditActions()).toEqual(["engagement.permission.denied"]);

    // Usage is counted for create, update and duplicate only
    grant(MANAGE, PEOPLE_VIEW);
    usage.recordEventUsage.mockClear();
    for (const name of ["create", "update", "duplicate"]) {
      usage.recordEventUsage.mockClear();
      expect((await call(name)).status).toBe(200);
      expect(usage.recordEventUsage, name).toHaveBeenCalledTimes(1);
      expect(usage.recordEventUsage).toHaveBeenCalledWith(TX, CLOCK);
    }
    usage.recordEventUsage.mockClear();
    for (const name of [
      "unpublish",
      "delete",
      "rsvps/add",
      "rsvps/delete",
      "restore",
      "delete-now",
      ...READS,
    ]) {
      expect((await call(name)).status, name).toBe(success(name));
    }
    expect(usage.recordEventUsage).not.toHaveBeenCalled();

    // Audit failure rolls back with 500
    db.appendAuditEvent.mockRejectedValueOnce(new Error("audit down"));
    expect((await call("create")).status).toBe(500);
  });

  it("answers 409 not_restorable for an event that is no longer in the Deleted list", async () => {
    for (const [name, write] of [
      ["restore", events.restore],
      ["delete-now", events.deleteNow],
    ] as const) {
      write.mockRejectedValueOnce(new DeletedItemsError("not_restorable"));
      const response = await call(name);
      expect(response.status, name).toBe(409);
      expect(await response.json(), name).toEqual({ error: "not_restorable" });
    }
  });

  it("stops the messages to the event's RSVPs in the delete's transaction, and no other write does", async () => {
    for (const name of WRITES.filter((write) => write !== "delete")) {
      await call(name);
    }
    expect(communications.stopEventMessages).not.toHaveBeenCalled();
    await call("delete");
    expect(communications.stopEventMessages).toHaveBeenCalledWith(
      TX,
      { orgId: ORG, communityId: COMMUNITY },
      { eventId: ID, now: CLOCK },
    );
  });

  it("pin 96: rsvps/list and rsvps/export carry Cache-Control no-store", async () => {
    const listRes = await call("rsvps/list");
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("cache-control")).toContain("no-store");

    const exportRes = await call("rsvps/export");
    expect(exportRes.status).toBe(200);
    expect(exportRes.headers.get("cache-control")).toBe("private, no-store");
    expect(exportRes.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(exportRes.headers.get("content-disposition")).toBe('attachment; filename="rsvps.csv"');
  });

  it("pin 100: invalid timeZone is refused with 400 empty body on every time-zone route", async () => {
    for (const name of TIMEZONE_ROUTES) {
      expect(
        (await call(name, { ...(BODIES[name] as object), timeZone: "Australia/Sydney" })).status,
        `${name} sydney`,
      ).toBe(200);
      expect(
        (await call(name, { ...(BODIES[name] as object), timeZone: "America/Los_Angeles" })).status,
        `${name} la`,
      ).toBe(200);
    }
    const callsAfterControls = repositoryCalls();
    for (const name of TIMEZONE_ROUTES) {
      for (const badZone of ["Not/AZone", ""]) {
        const res = await call(name, { ...(BODIES[name] as object), timeZone: badZone });
        expect(res.status, `${name} ${badZone}`).toBe(400);
        expect(await res.text(), `${name} ${badZone}`).toBe("");
      }
    }
    expect(repositoryCalls()).toBe(callsAfterControls);
  });

  it("pin 101: rsvps/add answers 409 with only the error code for full, duplicate, not_open and limit", async () => {
    expect((await call("rsvps/add")).status).toBe(200);
    for (const code of ["full", "duplicate", "not_open", "limit"] as const) {
      events.addRsvp.mockRejectedValueOnce(new EventsError(code));
      const res = await call("rsvps/add");
      expect(res.status, code).toBe(409);
      const body = (await res.json()) as Record<string, unknown>;
      expect(Object.keys(body), code).toEqual(["error"]);
      expect(body, code).toEqual({ error: code });
    }
  });

  it("validates create/update/list inputs at the route before calling the repository", async () => {
    const cases: [string, Record<string, unknown>][] = [
      ["create", { ...CREATE, title: "x".repeat(256) }],
      ["create", { ...CREATE, meetingLink: "http://example.org" }],
      ["create", { ...CREATE, startDate: "2026-12-20", endDate: "2026-12-19" }],
      ["create", { ...CREATE, categories: Array.from({ length: 21 }, (_, i) => `Cat${i}`) }],
      ["create", { ...CREATE, capacity: 100_001 }],
      ["list", { communitySlug: SLUG, timeZone: ZONE, page: 0 }],
      [
        "rsvps/add",
        { communitySlug: SLUG, eventId: ID, personId: "not-a-uuid", status: "attending" },
      ],
    ];
    for (const [name, body] of cases) {
      const res = await call(name, body);
      expect(res.status, name).toBe(400);
      expect(await res.text(), name).toBe("");
    }
    expect(repositoryCalls()).toBe(0);
  });

  it("exports events and rsvps as CSV with formula neutralisation and empty removed cells", async () => {
    events.listForExport.mockResolvedValueOnce([
      eventCsvRow({ title: "=SUM(A1)" }),
      eventCsvRow({ title: "Normal Event" }),
    ]);
    const evCsv = await call("export");
    expect(evCsv.status).toBe(200);
    expect(evCsv.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(evCsv.headers.get("cache-control")).toBe("private, no-store");
    expect(evCsv.headers.get("content-disposition")).toBe('attachment; filename="events.csv"');
    const evLines = (await evCsv.text()).split("\n");
    expect(evLines[0]).toBe(
      '"Title","Categories","Status","Start Date","Start Time","End Date","End Time","Location","Cost","RSVP Count","Capacity","Organizer"',
    );
    expect(evLines[1]).toContain(`"'=SUM(A1)"`);

    events.listRsvpsForExport.mockImplementationOnce(async (_s: unknown, _q: unknown, h?: Hooks) =>
      runHook(h, [
        rsvpCsvRow({ name: "=cmd" }),
        rsvpCsvRow({ kind: "removed", name: null, email: null, phone: null }),
      ]),
    );
    const rsvpCsv = await call("rsvps/export");
    expect(rsvpCsv.status).toBe(200);
    const rsvpLines = (await rsvpCsv.text()).split("\n");
    expect(rsvpLines[0]).toBe(
      '"Name Applicant","Date Of Apply","Phone Number","Email","RSVP Status"',
    );
    expect(rsvpLines[1]).toContain(`"'=cmd"`);
    expect(rsvpLines[2]).toBe('"","2026-12-12","","","Attending"');
  });

  it("forwards list filters and paging and separates get from view", async () => {
    await call("list", {
      communitySlug: SLUG,
      timeZone: ZONE,
      search: "50%",
      category: "Social",
      status: "published",
      lifecycle: "upcoming",
      page: 2,
    });
    expect(events.list).toHaveBeenCalledWith(
      { orgId: ORG, communityId: COMMUNITY },
      {
        timeZone: ZONE,
        search: "50%",
        category: "Social",
        status: "published",
        lifecycle: "upcoming",
        page: 2,
      },
    );

    await call("get");
    expect(events.get).toHaveBeenCalledWith(
      { orgId: ORG, communityId: COMMUNITY },
      { id: ID, timeZone: ZONE },
    );
    expect(events.view).not.toHaveBeenCalled();

    const viewed = await call("view");
    expect(events.view).toHaveBeenCalledWith(
      { orgId: ORG, communityId: COMMUNITY },
      { id: ID, timeZone: ZONE },
    );
    expect(((await viewed.json()) as { views: number }).views).toBe(2);
  });
});
