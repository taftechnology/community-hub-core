import { addMember } from "@community-hub/access/testing";
import { pastoralNotesListResponse } from "@community-hub/contracts/pastoral-notes";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import {
  claimSupportHandoff,
  findOrCreateUserByEmail,
  readSupportSession,
  startSupportSession,
  updateOwnName,
} from "@community-hub/identity";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import { pastoralNotesRoutes } from "./pastoral-notes-routes.js";
import { SUPPORT_SESSION_ROUTES } from "./support-actor.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import { CLOCK, arn, type World } from "./test-support/forms-public-harness.js";

// The four pastoral note routes over a real server and real Postgres. Everything here is synthetic.

const PORT = 18811;
const BASE = "/v1/pastoral-notes";
const ROUTES = ["/list", "/create", "/update", "/delete"];
const MARKER = "Kookaburrasentinel";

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

type Owner = { householdId: string } | { personId: string };

function bodies(owner: Owner): [string, Record<string, unknown>][] {
  const note = { body: `${MARKER} visit`, noChildDetails: true };
  return [
    ["/list", { ...owner }],
    ["/create", { ...owner, ...note }],
    ["/update", { ...owner, ...note, noteId: newId(), version: 1 }],
    ["/delete", { ...owner, noteId: newId() }],
  ];
}

describe("the pastoral notes routes", { timeout: 300_000 }, () => {
  let t: EnquiriesHarness;
  let w: World;
  // people.directory only, neither people entitlement, and read-only for billing.
  let contactsOnly: World;
  let none: World;
  let readOnly: World;
  let owner: Session;
  let admin: Session;
  let clergy: Session;
  let restricted: Session;
  let noView: Session;
  let householdId: string;
  let personId: string;
  let childId: string;
  let supportUserId: string | undefined;

  const call = async (
    route: string,
    session: Session | undefined,
    body: Record<string, unknown>,
    world: World = w,
  ) => {
    const answer = await t.post(
      `${BASE}${route}`,
      { communitySlug: await t.slugOf(world.scope), ...body },
      session?.accessToken,
    );
    expect(answer.headers.get("cache-control"), route).toBe("private, no-store");
    return answer;
  };
  const json = <T>(answer: { status: number; text: string }): T => {
    expect(answer.status, answer.text).toBe(200);
    return JSON.parse(answer.text) as T;
  };
  const list = async (session: Session, of: Owner) =>
    pastoralNotesListResponse.parse(json(await call("/list", session, of)));
  const create = async (session: Session, of: Owner, body = "A visit.") =>
    json<{ noteId: string; version: number }>(
      await call("/create", session, { ...of, body, noChildDetails: true }),
    );
  const denials = async (world: World = w) =>
    (await t.auditRows(world.scope.orgId, "people.permission.denied")).filter(
      (row) => row.purpose === "people.pastoral_note.access",
    );
  const noteCount = async (world: World = w) => {
    const rows = await t.direct<{ n: number }[]>`
      select count(*)::int as n from app.pastoral_notes
      where org_id = ${world.scope.orgId}::uuid
    `;
    return rows[0]!.n;
  };

  async function newWorld(label: string, keys: string[], billing: "ok" | "read_only" = "ok") {
    const world = await t.h.newWorld(label, { billing });
    const planKey = `synth_pn_plan_${world.scope.orgId.slice(-12)}`;
    await upsertPlan(t.platform, {
      key: planKey,
      entitlements: keys.map((key) => ({ key, limit: null })),
    });
    await assignPlan(t.platform, { organisationId: world.scope.orgId, planKey, now: CLOCK });
    return world;
  }

  async function family(world: World): Promise<string> {
    const made = await t.inScope(world.scope, (tx) =>
      createHousehold(tx, t.kms, arn(), { now: CLOCK, label: null, actorUserId: null }),
    );
    return made.householdId;
  }

  async function person(
    world: World,
    over: { givenName?: string; householdId?: string; child?: boolean } = {},
  ): Promise<string> {
    const made = await t.inScope(world.scope, (tx) =>
      createPerson(tx, t.kms, arn(), {
        now: CLOCK,
        declaredAdult: over.child !== true,
        householdId: over.householdId ?? null,
        dateOfBirth: null,
        givenName: over.givenName ?? "Synthetic",
        familyName: "Person",
        email: null,
        phone: null,
        actorUserId: null,
      }),
    );
    return made.personId;
  }

  async function link(userId: string, linkedPersonId: string): Promise<void> {
    await t.direct`
      insert into app.user_links (id, org_id, community_id, user_id, person_id)
      values (${newId()}, ${w.scope.orgId}::uuid, ${w.scope.communityId}::uuid,
        ${userId}::uuid, ${linkedPersonId}::uuid)
    `;
  }

  const accountName = (session: Session, name: string) =>
    updateOwnName(t.identity, t.kms, arn(), { userId: session.userId, name, now: CLOCK } as never);

  const writer = (label: string) =>
    t.withRole(w.scope, owner, label, { permissions: ["people.view", "people.pastoral_notes"] });

  // A real admin session of an operator, bound to the community (ADR 0034).
  async function supportSession(world: World): Promise<Session> {
    const identity = t.identity;
    const now = CLOCK;
    const { userId } = await findOrCreateUserByEmail(identity, t.kms, arn(), {
      email: `pn-support-${newId().slice(-8)}@example.test`,
      now,
    });
    supportUserId = userId;
    const past = new Date(now.getTime() - 3_600_000).toISOString();
    await t.direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, 'platform_support', ${Buffer.from(newId())},
        ${past}::timestamptz, ${past}::timestamptz, ${past}::timestamptz, ${null}
      )
    `;
    await createSession(identity, t.kms, arn(), {
      userId,
      now,
      kind: "operator",
      absoluteExpiresAt: new Date(now.getTime() + 8 * 3_600_000),
    });
    const operator = await t.direct<{ refresh_family: string }[]>`
      select refresh_family::text as refresh_family from identity.sessions
      where user_id = ${userId}::uuid and kind = 'operator' order by id desc limit 1
    `;
    const started = await startSupportSession(identity, t.kms, arn(), {
      operatorFamily: operator[0]!.refresh_family,
      operatorUserId: userId,
      orgId: world.scope.orgId,
      communityId: world.scope.communityId,
      now,
    });
    const claimed = await claimSupportHandoff(identity, t.kms, arn(), {
      code: started.handoffCode,
      now,
    });
    return { userId, accessToken: claimed!.accessToken };
  }

  beforeAll(async () => {
    t = await createEnquiriesHarness(PORT, lib, ({ staffDeps }) =>
      pastoralNotesRoutes({ ...staffDeps, checkout: staffDeps.checkout as never }),
    );
    await t.start();
    const both = ["people.directory", "people.households"];
    w = await newWorld("pn", both);
    contactsOnly = await newWorld("pncontacts", ["people.directory"]);
    none = await newWorld("pnnone", ["module.forms"]);
    readOnly = await newWorld("pnro", both, "read_only");
    owner = await t.owner(w.scope);
    admin = await t.withRole(w.scope, owner, "admin", { builtIn: "community_admin" });
    clergy = await writer("clergy");
    restricted = await t.withRole(w.scope, owner, "restricted", {
      permissions: ["people.view", "people.restricted.read"],
    });
    noView = await t.withRole(w.scope, owner, "noview", {
      permissions: ["people.pastoral_notes"],
    });
    householdId = await family(w);
    personId = await person(w);
    childId = await person(w, { householdId, child: true });
  }, 300_000);

  afterAll(async () => {
    // The harness removes only the users it signed in itself.
    if (supportUserId !== undefined) {
      const uid = supportUserId;
      await t.direct`delete from identity.support_handoffs where session_id in (select id from identity.sessions where user_id = ${uid}::uuid)`;
      await t.direct`delete from identity.operator_events where user_id = ${uid}::uuid`;
      await t.direct`delete from identity.operator_grants where user_id = ${uid}::uuid`;
      await t.identity`delete from identity.sessions where user_id = ${uid}::uuid`;
      await t.identity`delete from identity.users where id = ${uid}::uuid`;
    }
    await t?.stop();
  });

  it("lets the owner, a Community Admin and a custom role with the permission in, and names the writers", async () => {
    const of = { householdId: await family(w) };
    const cleric = await person(w, { givenName: "Linkedname" });
    await link(clergy.userId, cleric);
    await accountName(admin, "Account Adminname");
    await accountName(clergy, "Account Clergyname");
    const mine = await create(owner, of, `${MARKER} first`);
    await create(admin, of);
    await create(clergy, of);

    const page = await list(owner, of);
    expect(page.timeZone).toBe("Australia/Sydney");
    expect(page.nextCursor).toBeNull();
    expect(page.notes.map((n) => [n.writer, n.mine])).toEqual([
      // The linked contact's name wins over the account name.
      [{ kind: "member", name: "Linkedname Person" }, false],
      [{ kind: "member", name: "Account Adminname" }, false],
      // The owner has neither a contact nor an account name.
      [{ kind: "member", name: null }, true],
    ]);
    expect(page.notes[2]).toMatchObject({
      noteId: mine.noteId,
      version: 1,
      body: `${MARKER} first`,
      editedAt: null,
    });
    const raw = (await call("/list", admin, of)).text;
    for (const session of [owner, admin, clergy]) {
      expect(raw).not.toContain(session.userId);
    }
    expect(raw).not.toContain("@");
    expect((await list(admin, of)).notes).toHaveLength(3);
    expect((await list(clergy, of)).notes).toHaveLength(3);
  });

  it("gives no name for a writer linked to a child, and marks former and brought-over writers", async () => {
    const of = { personId: await person(w) };
    const linkedToChild = await writer("childlink");
    await link(linkedToChild.userId, childId);
    await accountName(linkedToChild, "Account Childlink");
    const removed = await writer("removed");
    await accountName(removed, "Account Removed");
    const deactivated = await writer("deactivated");
    await accountName(deactivated, "Account Deactivated");
    const imported = await create(owner, of);
    await create(deactivated, of);
    await create(removed, of);
    await create(linkedToChild, of);
    await t.direct`
      delete from app.community_role_grants
      where org_id = ${w.scope.orgId}::uuid and user_id = ${removed.userId}::uuid
    `;
    await t.direct`
      update app.organisation_members set status = 'deactivated'
      where org_id = ${w.scope.orgId}::uuid and user_id = ${deactivated.userId}::uuid
    `;
    await t.direct`
      update app.pastoral_notes set author_user_id = null where id = ${imported.noteId}::uuid
    `;

    const answer = await call("/list", owner, of);
    expect(pastoralNotesListResponse.parse(json(answer)).notes.map((n) => n.writer)).toEqual([
      { kind: "member", name: null },
      { kind: "former", name: null },
      { kind: "former", name: null },
      { kind: "imported", name: null },
    ]);
    expect(answer.text).not.toContain("Account");
  });

  it("refuses a caller without people.pastoral_notes and people.view, and records each refusal", async () => {
    const stranger = await t.owner((await newWorld("pnother", ["people.directory"])).scope);
    for (const session of [restricted, noView, stranger]) {
      const before = (await denials()).length;
      for (const of of [{ householdId }, { personId }]) {
        for (const [route, body] of bodies(of)) {
          const answer = await call(route, session, body);
          expect(answer.status, route).toBe(403);
          expect(answer.text).toBe("");
        }
      }
      expect((await denials()).length).toBe(before + 8);
    }
    for (const [route, body] of bodies({ personId })) {
      expect((await call(route, undefined, body)).status, route).toBe(401);
    }
    const last = (await denials()).at(-1)!;
    expect(last.actor_id).toBe(stranger.userId);
    expect(last.target_ids).toEqual([w.scope.orgId, w.scope.communityId]);
    expect(last.text).not.toContain(MARKER);
  });

  it("answers another community's family and contact as unknown", async () => {
    const other = await newWorld("pnsecond", ["people.directory", "people.households"]);
    const theirs = await t.owner(other.scope);
    for (const of of [{ householdId }, { personId }]) {
      for (const [route, body] of bodies(of)) {
        const answer = await call(route, theirs, body, other);
        expect(answer.status, route).toBe(404);
        expect(answer.text).toBe("");
      }
    }
  });

  it("needs people.households for a family and people.directory for a contact", async () => {
    const contactsOwner = await t.owner(contactsOnly.scope);
    const theirContact = await person(contactsOnly);
    for (const [route, body] of bodies({ householdId: await family(contactsOnly) })) {
      expect((await call(route, contactsOwner, body, contactsOnly)).status, route).toBe(403);
    }
    const listed = await call("/list", contactsOwner, { personId: theirContact }, contactsOnly);
    expect(listed.status, listed.text).toBe(200);

    const noneOwner = await t.owner(none.scope);
    for (const [route, body] of bodies({ personId: await person(none) })) {
      expect((await call(route, noneOwner, body, none)).status, route).toBe(403);
    }
    expect(await denials(none)).toEqual([]);
  });

  it("lets a read-only community read and not write", async () => {
    const theirs = await t.owner(readOnly.scope);
    const of = { householdId: await family(readOnly) };
    for (const [route, body] of bodies(of)) {
      const answer = await call(route, theirs, body, readOnly);
      expect(answer.status, route).toBe(route === "/list" ? 200 : 402);
    }
    expect(await noteCount(readOnly)).toBe(0);
  });

  it("refuses a session made with a backup code, and records it", async () => {
    const backup = await writer("backup");
    await t.setRecovery(backup.userId);
    const before = (await denials()).length;
    for (const [route, body] of bodies({ personId })) {
      const answer = await call(route, backup, body);
      expect(answer.status, route).toBe(403);
      expect(JSON.parse(answer.text)).toEqual({ error: "recovery_session" });
    }
    expect((await denials()).length).toBe(before + ROUTES.length);
  });

  it("asks for no fresh second factor", async () => {
    await t.setFresh(clergy.userId, null);
    const of = { personId: await person(w) };
    await create(clergy, of);
    expect((await list(clergy, of)).notes).toHaveLength(1);
  });

  it("is on no support session route list", () => {
    for (const route of ROUTES) {
      expect(SUPPORT_SESSION_ROUTES.has(`POST ${BASE}${route}`), route).toBe(false);
    }
  });

  it("refuses a support session on every route", async () => {
    const support = await supportSession(w);
    expect(
      await readSupportSession(t.identity, t.kms, arn(), {
        accessToken: support.accessToken,
        now: CLOCK,
      }),
    ).toMatchObject({ orgId: w.scope.orgId });
    const before = await noteCount();
    for (const [route, body] of bodies({ householdId })) {
      const answer = await call(route, support, body);
      expect(answer.status, route).toBe(401);
      expect(answer.text, route).not.toContain(MARKER);
    }
    expect(await noteCount()).toBe(before);
  });

  it("refuses a write without the confirmation, and a child's id as an unknown one", async () => {
    const before = await noteCount();
    for (const noChildDetails of [undefined, false]) {
      const answer = await call("/create", owner, { personId, body: "A visit.", noChildDetails });
      expect(answer.status).toBe(400);
    }
    const { noteId } = await create(owner, { personId });
    for (const noChildDetails of [undefined, false]) {
      const answer = await call("/update", owner, {
        personId,
        noteId,
        version: 1,
        body: "Changed.",
        noChildDetails,
      });
      expect(answer.status).toBe(400);
    }
    expect(await noteCount()).toBe(before + 1);
    for (const id of [childId, newId()]) {
      for (const [route, body] of bodies({ personId: id })) {
        const answer = await call(route, owner, body);
        expect(answer.status, route).toBe(404);
        expect(answer.text).toBe("");
      }
    }
  });

  it("keeps another writer's words, refuses a stale version and the 501st note, and deletes", async () => {
    const of = { householdId: await family(w) };
    const { noteId } = await create(clergy, of, "As written.");
    const change = { ...of, noteId, version: 1, body: `${MARKER} change`, noChildDetails: true };

    const before = (await denials()).length;
    const refused = await call("/update", owner, change);
    expect(refused.status).toBe(403);
    expect(JSON.parse(refused.text)).toEqual({ code: "not_note_writer" });
    expect((await denials()).length).toBe(before + 1);
    expect((await list(owner, of)).notes[0]).toMatchObject({ body: "As written.", version: 1 });

    const saved = json<{ version: number; editedAt: string }>(
      await call("/update", clergy, change),
    );
    expect(saved).toMatchObject({ noteId, version: 2 });
    expect((await list(clergy, of)).notes[0]).toMatchObject({
      version: 2,
      editedAt: saved.editedAt,
    });
    const stale = await call("/update", clergy, change);
    expect(stale.status).toBe(409);
    expect(JSON.parse(stale.text)).toEqual({ code: "conflict" });

    await t.direct`
      insert into app.pastoral_notes
        (id, org_id, community_id, household_id, version, body, created_at, updated_at)
      select gen_random_uuid(), ${w.scope.orgId}::uuid, ${w.scope.communityId}::uuid,
        ${of.householdId}::uuid, 1, '\\x00'::bytea, '2000-01-01', '2000-01-01'
      from generate_series(1, 499)
    `;
    const full = await call("/create", clergy, { ...of, body: MARKER, noChildDetails: true });
    expect(full.status).toBe(409);
    expect(JSON.parse(full.text)).toEqual({ code: "too_many" });

    expect(json(await call("/delete", owner, { ...of, noteId }))).toEqual({ deleted: true });
    expect((await call("/delete", owner, { ...of, noteId })).status).toBe(404);
  });

  it("takes a note of 5,000 four-byte characters through the server", async () => {
    const of = { personId: await person(w) };
    const longest = "\u{1F600}".repeat(5_000);
    const { noteId } = await create(owner, of, longest);
    const changed = await call("/update", owner, {
      ...of,
      noteId,
      version: 1,
      body: longest,
      noChildDetails: true,
    });
    expect(changed.status, changed.text).toBe(200);
    expect((await list(owner, of)).notes[0]?.body).toBe(longest);
  });

  it("puts no text in an error answer, a log line or an audit row", async () => {
    const long = `${MARKER} ${"a".repeat(5_000)}`;
    for (const body of [
      { personId, body: long, noChildDetails: true },
      { personId, body: MARKER },
      { personId, body: MARKER, noChildDetails: true, extra: MARKER },
    ]) {
      const answer = await call("/create", owner, body);
      expect(answer.status).toBe(400);
      expect(answer.text).toBe("");
    }
    expect(t.log.length).toBeGreaterThan(0);
    expect(JSON.stringify(t.log)).not.toContain(MARKER);
    const rows = await t.auditRows(w.scope.orgId, "people.%");
    expect(rows.map((row) => row.text).join()).not.toContain(MARKER);
  });
});
