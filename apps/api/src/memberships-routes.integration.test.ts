import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  membershipsEmailsListResponse,
  membershipsListResponse,
  membershipsPlansListResponse,
  membershipsQuoteResponse,
  membershipsReadResponse,
  membershipsTemplatesListResponse,
} from "@community-hub/contracts/memberships";
import { newId } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter } from "@community-hub/forms";
import { readUserEmails } from "@community-hub/identity";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { MembershipMessage } from "./mail/ses-membership.js";
import { membershipsRoutes } from "./memberships-routes.js";
import { createMembershipsSealer } from "./memberships-sealer.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, arn, type World } from "./test-support/forms-public-harness.js";

// Task 4 of the membership plan: the staff routes of members, plans and emails over a real server
// and real Postgres. Everything here is synthetic.

const PORT = 18798;

const lib: EnquiriesLib = {
  addMember,
  plaintext: {
    app: createPlaintextAppSql as never,
    direct: createPlaintextDirectSql as never,
    identity: createPlaintextIdentitySql as never,
    platform: createPlaintextPlatformSql as never,
  },
  newKms: () => createLocalKmsPort(),
};

const BASE = "/v1/memberships";

const WRITES = [
  "/create",
  "/update",
  "/renew",
  "/status",
  "/delete",
  "/plans/create",
  "/plans/update",
  "/plans/delete",
  "/emails/remove",
  "/templates/save",
  "/templates/test",
];
const ROUTES = [
  ...WRITES,
  "/list",
  "/read",
  "/quote",
  "/plans/list",
  "/emails/list",
  "/templates/list",
];

// The harness clock is in December 2026.
const TODAY = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(CLOCK);
const year = Number(TODAY.slice(0, 4));

const plan = {
  name: "Plansentinel",
  type: "annual",
  priceCents: 12000,
  partYearPrice: false,
  status: "published",
};
const NOTES = "Notesentinel";

function bodies(): [string, Record<string, unknown>][] {
  const id = newId();
  return [
    ["/list", {}],
    ["/read", { id }],
    ["/quote", { kind: "join", planId: id, startsOn: TODAY }],
    ["/create", { personId: id, planId: id, startsOn: TODAY, status: "active" }],
    ["/update", { id, version: 1, planId: id, startsOn: TODAY, notes: null, emailsEnabled: true }],
    ["/renew", { id, version: 1, planId: id }],
    ["/status", { id, status: "inactive" }],
    ["/delete", { id }],
    ["/plans/list", {}],
    ["/plans/create", plan],
    ["/plans/update", { ...plan, id, version: 1 }],
    ["/plans/delete", { id }],
    ["/emails/list", {}],
    ["/emails/remove", { ids: [id] }],
    ["/templates/list", {}],
    ["/templates/save", { kind: "welcome", enabled: true, subject: "S", body: "B" }],
    ["/templates/test", { kind: "welcome" }],
  ];
}

describe("the memberships routes", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let w: World;
  let bare: World;
  let other: World;
  let slug: string;
  let bareSlug: string;
  let otherSlug: string;
  let admin: Session;
  let manager: Session;
  let managerOnly: Session;
  let outsider: Session;
  let stranger: Session;
  let seq = 0;
  let mailOn = true;
  let mailFails = false;
  let held = false;
  const sent: MembershipMessage[] = [];
  const counted: string[] = [];

  const call = (route: string, session: Session | undefined, body: Record<string, unknown>) =>
    t.post(`${BASE}${route}`, { communitySlug: slug, ...body }, session?.accessToken);
  const rows = (action: string) => t.auditRows(w.scope.orgId, action);
  const json = (answer: { text: string }) => JSON.parse(answer.text);

  async function ok(route: string, body: Record<string, unknown>, session = manager) {
    const answer = await call(route, session, body);
    expect(answer.status, `${route} ${answer.text}`).toBe(200);
    expect(answer.headers.get("cache-control"), route).toBe("private, no-store");
    return json(answer);
  }

  async function refused(
    route: string,
    body: Record<string, unknown>,
    status: number,
    code?: string,
    session = manager,
  ) {
    const answer = await call(route, session, body);
    expect(answer.status, `${route} ${answer.text}`).toBe(status);
    expect(answer.text, route).toBe(code === undefined ? "" : JSON.stringify({ code }));
    expect(answer.headers.get("cache-control"), route).toBe("private, no-store");
  }

  async function contact(world: World, childOf?: string) {
    seq += 1;
    const child = childOf !== undefined;
    return t.inScope(world.scope, async (tx) => {
      const made = await createPerson(tx, t.kms, arn(), {
        now: CLOCK,
        declaredAdult: !child,
        householdId: childOf ?? null,
        dateOfBirth: child ? `${year - 8}-01-01` : null,
        givenName: "Alex",
        familyName: `Person${seq}`,
        email: child ? null : `alex.person${seq}@example.com`,
        phone: child ? null : `04000000${String(seq).padStart(2, "0")}`,
        actorUserId: null,
      });
      return made.personId;
    });
  }

  async function newPlan(over: Record<string, unknown> = {}): Promise<string> {
    seq += 1;
    return (await ok("/plans/create", { ...plan, name: `Plansentinel ${seq}`, ...over })).id;
  }

  async function newMembership(
    over: Record<string, unknown> = {},
  ): Promise<{ id: string; personId: string; planId: string }> {
    const planId = (over.planId as string | undefined) ?? (await newPlan());
    const personId = await contact(w);
    const made = await ok("/create", {
      personId,
      planId,
      startsOn: TODAY,
      status: "active",
      ...over,
    });
    return { id: made.id, personId, planId };
  }

  const read = async (id: string) =>
    membershipsReadResponse.parse(await ok("/read", { id })).membership;

  const memberships = async () =>
    (
      await t.direct`select 1 from app.memberships where community_id = ${w.scope.communityId}::uuid`
    ).length;

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) =>
      membershipsRoutes({
        ...staffDeps,
        checkout: staffDeps.checkout as never,
        // No membership here was paid online, so nothing is asked of a provider.
        provider: {} as never,
        sealer: createMembershipsSealer({ kms: () => t.kms, keyArn: arn() }),
        testEmail: {
          get mail() {
            return mailOn
              ? {
                  send: async (message: MembershipMessage) => {
                    if (mailFails) {
                      throw new Error("refused");
                    }
                    sent.push(message);
                  },
                }
              : undefined;
          },
          brake: { holds: async () => held, sent: () => void counted.push("sent") },
          readEmails: (userIds) =>
            (
              staffDeps.checkout as never as (
                role: string,
                run: (sql: never) => Promise<Map<string, string>>,
              ) => Promise<Map<string, string>>
            )("identity", (sql) => readUserEmails(sql, t.kms, arn(), userIds)),
          limiter: (sql) =>
            createFormsRateLimiter({
              sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
              now: () => CLOCK,
            }),
        },
      }),
    );
    await t.start();
    w = await t.h.newWorld("mem");
    bare = await t.h.newWorld("membare");
    other = await t.h.newWorld("memother");
    // The first and third worlds have Membership in their plans; the second does not.
    const planKey = `synth_mem_plan_${w.scope.orgId.slice(-12)}`;
    await upsertPlan(t.platform, {
      key: planKey,
      entitlements: [
        { key: "module.membership", limit: null },
        { key: "module.forms", limit: null },
        { key: "people.directory", limit: null },
        { key: "people.households", limit: null },
      ],
    });
    for (const world of [w, other]) {
      await assignPlan(t.platform, { organisationId: world.scope.orgId, planKey, now: CLOCK });
    }
    slug = await t.slugOf(w.scope);
    bareSlug = await t.slugOf(bare.scope);
    otherSlug = await t.slugOf(other.scope);
    admin = await t.owner(w.scope);
    stranger = await t.owner(other.scope);
    manager = await t.withRole(w.scope, admin, "manager", {
      permissions: ["membership.manage", "people.view"],
    });
    managerOnly = await t.withRole(w.scope, admin, "managerOnly", {
      permissions: ["membership.manage"],
    });
    outsider = await t.withRole(w.scope, admin, "outsider", {
      permissions: ["records.manage", "people.view"],
    });
  }, 300_000);

  afterAll(async () => {
    await t?.stop();
  });

  it("checks module.membership before the permission: no row is written for an unentitled community", async () => {
    const owner = await t.owner(bare.scope);
    const before = (await t.auditRows(bare.scope.orgId, "membership.%")).length;
    for (const [route, body] of bodies()) {
      for (const session of [owner, admin]) {
        const answer = await t.post(
          `${BASE}${route}`,
          { communitySlug: bareSlug, ...body },
          session.accessToken,
        );
        expect(answer.status, route).toBe(403);
      }
    }
    expect((await t.auditRows(bare.scope.orgId, "membership.%")).length).toBe(before);
  });

  it("refuses a caller without membership.manage on every route with a denial row, and no session", async () => {
    const before = (await rows("membership.permission.denied")).length;
    for (const [route, body] of bodies()) {
      await refused(route, body, 403, undefined, outsider);
      expect((await call(route, undefined, body)).status, route).toBe(401);
    }
    expect((await rows("membership.permission.denied")).length).toBe(before + ROUTES.length);
  });

  it("needs people.view as well to add a member, and for nothing else", async () => {
    const planId = await newPlan();
    const personId = await contact(w);
    const before = (await rows("membership.permission.denied")).length;
    const body = { personId, planId, startsOn: TODAY, status: "active" };
    await refused("/create", body, 403, undefined, managerOnly);
    expect((await rows("membership.permission.denied")).length).toBe(before + 1);
    await ok("/plans/list", {}, managerOnly);
    await ok("/list", {}, managerOnly);
    await ok("/create", body);
  });

  it("refuses a staff member of another community", async () => {
    for (const [route, body] of bodies()) {
      expect((await call(route, stranger, body)).status, route).toBe(403);
    }
  });

  it("finds nothing of another community's from one's own", async () => {
    const mine = await newMembership();
    const theirs = (route: string, body: Record<string, unknown>) =>
      t.post(`${BASE}${route}`, { communitySlug: otherSlug, ...body }, stranger.accessToken);
    expect((await theirs("/read", { id: mine.id })).status).toBe(404);
    expect((await theirs("/delete", { id: mine.id })).status).toBe(404);
    expect((await theirs("/status", { id: mine.id, status: "inactive" })).status).toBe(404);
    expect((await theirs("/renew", { id: mine.id, version: 1, planId: mine.planId })).status).toBe(
      404,
    );
    expect((await theirs("/plans/delete", { id: mine.planId })).status).toBe(404);
    const listed = membershipsListResponse.parse(json(await theirs("/list", {})));
    expect(listed.memberships).toEqual([]);
    expect(listed.cards.total).toBe(0);
    expect((await theirs("/plans/list", {})).text).toBe(
      JSON.stringify({ plans: [], settings: { pricesIncludeGst: false, hasAbn: false } }),
    );
    await read(mine.id);
  });

  it("is on no support session route list", () => {
    expect(ROUTES).toHaveLength(17);
    for (const route of ROUTES) {
      expect(SUPPORT_SESSION_ROUTES.has(`POST ${BASE}${route}`), route).toBe(false);
    }
  });

  it("gives one answer for a child, a deleted, an unknown and another community's contact", async () => {
    const planId = await newPlan();
    const { householdId } = await t.inScope(w.scope, (tx) =>
      createHousehold(tx, t.kms, arn(), { now: CLOCK, label: null, actorUserId: null }),
    );
    const child = await contact(w, householdId);
    const gone = await contact(w);
    await t.direct.begin(async (tx) => {
      await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
      await tx`update app.persons set deleted_at = now(), deleted_by = ${newId()}::uuid where id = ${gone}::uuid`;
      await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
    });
    const elsewhere = await contact(other);
    const before = await memberships();
    for (const personId of [child, gone, newId(), elsewhere]) {
      for (const startsOn of [TODAY, `${year + 5}-01-01`]) {
        const body = { personId, planId, startsOn, status: "active" };
        await refused("/create", body, 409, "contact_gone");
      }
    }
    expect(await memberships()).toBe(before);
  });

  it("takes no amount from the body", async () => {
    const planId = await newPlan();
    const personId = await contact(w);
    const before = await memberships();
    const create = { personId, planId, startsOn: TODAY, status: "active" };
    await refused("/create", { ...create, amountCents: 1 }, 400);
    expect(await memberships()).toBe(before);
    const mine = await newMembership();
    const renewal = { id: mine.id, version: 1, planId: mine.planId };
    await refused("/renew", { ...renewal, amountCents: 1 }, 400);
    await refused("/quote", { kind: "join", planId, startsOn: TODAY, amountCents: 1 }, 400);
    await refused(
      "/update",
      { ...renewal, startsOn: TODAY, notes: null, emailsEnabled: true, amountCents: 1 },
      400,
    );
    expect((await read(mine.id)).terms).toMatchObject([{ amountCents: 12000 }]);
  });

  it("refuses a start more than a year ahead", async () => {
    const planId = await newPlan();
    const personId = await contact(w);
    const tooFar = `${year + 2}-01-01`;
    await refused("/quote", { kind: "join", planId, startsOn: tooFar }, 400);
    await refused("/create", { personId, planId, startsOn: tooFar, status: "active" }, 400);
  });

  it("quotes, adds, lists and reads a member, with the numbers as shown", async () => {
    const planId = await newPlan({ partYearPrice: true, termStartMonth: 7 });
    const quoted = membershipsQuoteResponse.parse(
      await ok("/quote", { kind: "join", planId, startsOn: TODAY }),
    );
    expect(quoted).toMatchObject({
      startsOn: TODAY,
      endsOn: `${year + 1}-06-30`,
      amountCents: 7000,
    });
    const mine = await newMembership({ planId, notes: NOTES });
    const detail = await read(mine.id);
    expect(detail).toMatchObject({
      personId: mine.personId,
      notes: NOTES,
      status: "active",
      emailsEnabled: true,
      terms: [{ amountCents: 7000, endsOn: `${year + 1}-06-30` }],
    });
    expect(detail.number).toMatch(/^MEM\d{6}$/);
    expect(detail.invoiceNumber).toMatch(/^INV\d{6}$/);
    expect(detail.terms[0]!.invoiceNumber).toBe(detail.invoiceNumber);
    expect(detail.phone).toMatch(/^04/);

    const listed = membershipsListResponse.parse(await ok("/list", { search: detail.number }));
    expect(listed.memberships.map((row) => row.id)).toEqual([mine.id]);
    expect(listed.memberships[0]).not.toHaveProperty("notes");
    expect(listed.cards.total).toBeGreaterThan(0);
    expect(listed.timeZone).toBe("Australia/Sydney");
    const byEmail = membershipsListResponse.parse(await ok("/list", { search: detail.email! }));
    expect(byEmail.memberships.map((row) => row.id)).toEqual([mine.id]);
    const byStatus = membershipsListResponse.parse(await ok("/list", { status: "inactive" }));
    expect(byStatus.memberships).toEqual([]);
    await refused("/list", { cursor: "nonsense" }, 400);
    await refused("/read", { id: newId() }, 404);
  });

  it("updates, renews, makes inactive, activates and deletes, each over the version read", async () => {
    const mine = await newMembership();
    const edit = {
      id: mine.id,
      version: 1,
      planId: mine.planId,
      startsOn: TODAY,
      notes: null,
      emailsEnabled: false,
    };
    await ok("/update", edit);
    expect((await read(mine.id)).emailsEnabled).toBe(false);
    await refused("/update", edit, 409, "conflict");

    const renewal = { id: mine.id, version: 2, planId: mine.planId };
    const quoted = membershipsQuoteResponse.parse(
      await ok("/quote", { kind: "renew", membershipId: mine.id, planId: mine.planId }),
    );
    await refused("/renew", { ...renewal, startsOn: TODAY }, 409, "overlaps_term");
    await ok("/renew", renewal);
    const renewed = await read(mine.id);
    expect(renewed.terms).toHaveLength(2);
    expect(renewed.terms[0]).toMatchObject({
      startsOn: quoted.startsOn,
      endsOn: quoted.endsOn,
      amountCents: quoted.amountCents,
    });
    await refused("/renew", { ...renewal, version: 3 }, 409, "term_not_started");
    await ok("/quote", {
      kind: "edit",
      membershipId: mine.id,
      planId: mine.planId,
      startsOn: renewed.terms[0]!.startsOn,
    });

    await ok("/status", { id: mine.id, status: "inactive" });
    await refused("/status", { id: mine.id, status: "inactive" }, 409, "invalid_status");
    await ok("/status", { id: mine.id, status: "active" });
    await ok("/delete", { id: mine.id });
    await refused("/delete", { id: mine.id }, 404);
  });

  it("keeps the other refusals distinct", async () => {
    const mine = await newMembership();
    const again = { personId: mine.personId, planId: mine.planId, startsOn: TODAY };
    await refused("/create", { ...again, status: "pending" }, 409, "already_member");
    const draft = await newPlan({ status: "draft" });
    await refused(
      "/create",
      { ...again, planId: draft, status: "active" },
      409,
      "plan_unavailable",
    );
    const past = await newMembership({ startsOn: `${year - 3}-01-01` });
    await ok("/status", { id: past.id, status: "inactive" });
    await refused("/status", { id: past.id, status: "active" }, 409, "term_ended");
  });

  it("creates, changes and deletes plans", async () => {
    const id = await newPlan({ name: "Household", features: ["Hall hire"] });
    await refused("/plans/create", { ...plan, name: "household" }, 409, "name_taken");
    await refused("/plans/create", { ...plan, name: "Call 0400000000" }, 400);
    await ok("/plans/update", { ...plan, id, version: 1, name: "Household", priceCents: 500 });
    await refused("/plans/update", { ...plan, id, version: 1 }, 409, "conflict");
    const listed = membershipsPlansListResponse.parse(await ok("/plans/list", {}));
    expect(listed.plans.find((row) => row.id === id)).toMatchObject({
      priceCents: 500,
      version: 2,
      activeMembers: 0,
    });
    await ok("/plans/delete", { id });
    await refused("/plans/delete", { id }, 404);
    await refused("/plans/update", { ...plan, id, version: 3 }, 404);
    for (;;) {
      const now = membershipsPlansListResponse.parse(await ok("/plans/list", {})).plans;
      if (now.length >= 50) {
        break;
      }
      await newPlan();
    }
    await refused("/plans/create", { ...plan, name: "One more" }, 409, "limit_reached");
  });

  it("lists the three templates, saves one and names an unknown fill-in", async () => {
    const before = membershipsTemplatesListResponse.parse(await ok("/templates/list", {}));
    expect(before.templates.map((row) => [row.kind, row.enabled])).toEqual([
      ["welcome", true],
      ["renewal", true],
      ["expired", true],
    ]);
    expect(before.templates[0]!.subject).toBe("Welcome to Our Community!");
    const words = { kind: "renewal", enabled: false, subject: "Due", body: "{{renewal_date}}" };
    await ok("/templates/save", words);
    const after = membershipsTemplatesListResponse.parse(await ok("/templates/list", {}));
    expect(after.templates[1]).toEqual(words);
    const unknown = await call("/templates/save", manager, {
      ...words,
      body: "{{address}} {{renewal_date}}",
    });
    expect(unknown.status).toBe(422);
    expect(json(unknown)).toEqual({ code: "unknown_fill_ins", fillIns: ["{{address}}"] });
    await refused("/templates/save", { ...words, subject: "x".repeat(151) }, 400);
    await refused("/templates/save", { ...words, body: " " }, 400);
    expect((await rows("membership.template.saved")).length).toBe(1);
  });

  it("queues a welcome when asked, on create and on activate, and shows it in the log", async () => {
    // The community already holds as many plans as it may.
    const planId = membershipsPlansListResponse
      .parse(await ok("/plans/list", {}))
      .plans.find((row) => row.status === "published")!.id;
    const added = await newMembership({ planId, sendWelcome: true });
    const pending = await newMembership({ planId, status: "pending" });
    await ok("/status", { id: pending.id, status: "active", sendWelcome: true });
    const silent = await newMembership({ planId });
    const log = membershipsEmailsListResponse.parse(await ok("/emails/list", {}));
    expect(log.emails.map((line) => line.membershipId).sort()).toEqual(
      [added.id, pending.id].sort(),
    );
    expect(log.emails.map((line) => line.membershipId)).not.toContain(silent.id);
    expect(log.emails[0]).toMatchObject({ kind: "welcome", status: "waiting", reason: null });
    expect(log.emails[0]!.email).toContain("@example.com");
    expect(log).toMatchObject({ sent: 0, nextCursor: null });
    const ids = log.emails.map((line) => line.id);
    expect(await ok("/emails/remove", { ids })).toEqual({ removed: 2 });
    expect(await ok("/emails/remove", { ids })).toEqual({ removed: 0 });
    expect((await ok("/emails/list", {})).emails).toEqual([]);
    await refused("/emails/remove", { ids: [] }, 400);
    await refused("/emails/list", { cursor: "nonsense" }, 400);
    expect((await rows("membership.email.removed")).length).toBe(1);
  });

  it("sends a test to the caller's own address only, with made-up details", async () => {
    const before = (await rows("membership.email.test_sent")).length;
    for (const extra of [{ to: "x@example.com" }, { email: "x@example.com" }]) {
      await refused("/templates/test", { kind: "welcome", ...extra }, 400);
    }
    expect(sent).toEqual([]);
    expect(await ok("/templates/test", { kind: "welcome" })).toEqual({ sent: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toMatch(/^enq-manager-.*@example\.test$/);
    expect(sent[0]!.text).toContain("Alex Sample");
    expect(sent[0]!.text).toContain("To stop emails about your membership, ");
    expect(counted).toHaveLength(1);
    expect((await rows("membership.email.test_sent")).length).toBe(before + 1);
    expect(JSON.stringify(await rows("membership.email.test_sent"))).not.toContain("example");
  });

  it("answers 503 to a test while emails are off, the brake holds or the send fails", async () => {
    const before = sent.length;
    mailOn = false;
    await refused("/templates/test", { kind: "welcome" }, 503);
    mailOn = true;
    held = true;
    await refused("/templates/test", { kind: "welcome" }, 503);
    held = false;
    expect(sent).toHaveLength(before);
    mailFails = true;
    await refused("/templates/test", { kind: "welcome" }, 503);
    mailFails = false;
  });

  it("limits how often one person can send themselves a test", async () => {
    const test = () => call("/templates/test", managerOnly, { kind: "expired" });
    for (let i = 0; i < 10; i += 1) {
      expect((await test()).status).toBe(200);
    }
    expect((await test()).status).toBe(429);
    await ok("/templates/test", { kind: "expired" });
  });

  it("writes no name, email, phone, number or note into a log line or an audit row", async () => {
    const audited = JSON.stringify(await t.auditRows(w.scope.orgId, "membership.%"));
    const logged = JSON.stringify(t.log);
    expect(audited).toContain("membership.membership.created");
    expect(logged).toContain(`${BASE}/create`);
    for (const value of [NOTES, "Plansentinel", "example.com", "Alex", "MEM000", "INV000"]) {
      expect(logged, value).not.toContain(value);
      expect(audited, value).not.toContain(value);
    }
  });
});
