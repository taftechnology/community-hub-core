import { bootstrapOwner } from "@community-hub/access";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { withAppTransaction, type AppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { withRequest } from "@community-hub/kernel";
import { addMembers, createGroup } from "@community-hub/groups";
import { createHousehold, createPastoralNote, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { accessRoutes } from "./access-routes.js";
import { compatAuthRoutes } from "./compat/auth-routes.js";
import { compatCertificateRoutes } from "./compat/certificate-routes.js";
import { compatFamilyRoutes } from "./compat/family-routes.js";
import { compatRsvpRoutes } from "./compat/rsvp-routes.js";
import { groupsRoutes } from "./groups-routes.js";
import { householdRoutes } from "./household-routes.js";
import { lifeEventRoutes } from "./life-event-routes.js";
import { membershipsRoutes } from "./memberships-routes.js";
import { peopleRoutes } from "./people-routes.js";
import { CLOCK, KEY_ARN, REQUEST_ID, createCompatHarness } from "./test-support/compat-harness.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";

// No read other than the pastoral note routes gives a note or says that one exists (spec
// 2026-12-30-pastoral-notes). A family and a contact hold notes with a marker word; the staff and
// app reads of that family and contact are called and searched for it. Everything is synthetic.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

const MARKER = "Kookaburrasentinel";
const API = { host: "au.api.example.test" };

describe("reads outside pastoral notes", { timeout: 240_000 }, () => {
  let w: Awaited<ReturnType<typeof h.world>>;
  let staffToken: string;
  let staffUserId: string | undefined;
  let appAuth: Record<string, string>;
  let householdId: string;
  let personId: string;
  let groupId: string;

  const inTenant = <T>(run: (tx: AppTransaction) => Promise<T>) =>
    withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(h.app, w, run));

  beforeAll(async () => {
    await h.start();
    const deps = {
      checkout: h.checkout as never,
      kms: h.kms,
      keyArn: KEY_ARN,
      now: () => new Date(),
      apiHostname: API.host,
      log: () => undefined,
      guardLog: () => undefined,
    };
    h.setRoutes([
      ...compatAuthRoutes(h.compatDeps, h.handlers),
      ...compatFamilyRoutes(h.compatDeps, h.handlers),
      ...compatRsvpRoutes(h.compatDeps, h.handlers),
      ...compatCertificateRoutes(h.compatDeps, h.handlers),
      ...peopleRoutes(deps),
      ...householdRoutes({ ...deps, files: undefined }),
      ...lifeEventRoutes({ ...deps, files: undefined }),
      ...groupsRoutes(deps),
      ...accessRoutes(deps),
      // The reads use none of the payment or mail deps.
      ...membershipsRoutes(deps as never),
    ]);

    w = await h.world("pn-reads");
    const planKey = `synth_pn_reads_${h.sfx}`;
    await upsertPlan(h.platform, {
      key: planKey,
      entitlements: [
        "mobile.listing",
        "module.forms",
        "module.engagement",
        "module.membership",
        "people.households",
        "people.directory",
        "groups.basic",
      ].map((key) => ({ key, limit: null })),
    });
    await assignPlan(h.platform, { organisationId: w.orgId, planKey, now: CLOCK });

    const staff = await signInWithTotpInProcess(
      h.identity,
      h.kms,
      KEY_ARN,
      h.address(),
      new Date(),
    );
    staffToken = staff.accessToken;
    staffUserId = staff.userId;
    const email = h.address();
    await inTenant(async (tx) => {
      const now = new Date();
      await bootstrapOwner(tx, { now, userId: staff.userId, actorUserId: staff.userId });
      const actorUserId = staff.userId;
      householdId = (
        await createHousehold(tx, h.kms, KEY_ARN, { now, label: "Quill Family", actorUserId })
      ).householdId;
      personId = (
        await createPerson(tx, h.kms, KEY_ARN, {
          now,
          declaredAdult: true,
          householdId,
          dateOfBirth: null,
          givenName: "Mary",
          familyName: "Quillfeather",
          email,
          phone: null,
          actorUserId,
          source: "manual",
        })
      ).personId;
      groupId = (
        await createGroup(
          tx,
          { now, name: "Readers", kind: "group", actorUserId },
          { kms: h.kms, keyArn: KEY_ARN },
        )
      ).id;
      await addMembers(tx, {
        groupId,
        personIds: [personId],
        now,
        actorUserId,
        childView: "presence",
      });
      for (const owner of [{ householdId }, { personId }]) {
        await createPastoralNote(tx, h.kms, KEY_ARN, {
          ...owner,
          body: `${MARKER} visit`,
          actorUserId,
          now,
        });
      }
    });
    const signedIn = await h.signIn(w, email);
    appAuth = { authorization: `Bearer ${signedIn.token}` };
  }, 240_000);

  afterAll(async () => {
    // Another file that empties identity.users would stop on this user's second factor.
    if (staffUserId !== undefined) {
      await h.identity`delete from identity.backup_codes where user_id = ${staffUserId}::uuid`;
      await h.identity`delete from identity.totp_credentials where user_id = ${staffUserId}::uuid`;
      await h.identity`delete from identity.sessions where user_id = ${staffUserId}::uuid`;
      await h.identity`delete from identity.users where id = ${staffUserId}::uuid`;
    }
    await h.stop();
  });

  const clean = (name: string, status: number, text: string) => {
    expect(status, `${name}: ${text}`).toBe(200);
    expect(text, name).not.toContain(MARKER);
    // Nor a new field that says there are notes.
    expect(text, name).not.toMatch(/"[^"]*(pastoral|noteCount|hasNotes)[^"]*":/i);
  };

  it("finds no note in any staff read of the family or the contact", async () => {
    const reads: [string, Record<string, unknown>][] = [
      ["/v1/people/list", {}],
      ["/v1/people/read", { personId }],
      ["/v1/people/activity", { personId }],
      ["/v1/people/family", { personId }],
      ["/v1/people/groups", { personId }],
      ["/v1/people/summary", { addedSince: "2000-01-01T00:00:00Z" }],
      ["/v1/people/life-events/list", { personId }],
      ["/v1/households/list", {}],
      ["/v1/households/read", { householdId }],
      ["/v1/households/emergency-contacts/read", { householdId }],
      ["/v1/groups/list", {}],
      ["/v1/groups/read", { groupId }],
      ["/v1/groups/members/list", { groupId }],
      ["/v1/groups/export", { groupId }],
      ["/v1/memberships/list", {}],
      ["/v1/access/users/list", {}],
    ];
    for (const [path, body] of reads) {
      const answer = await h.call(API, "POST", path, {
        json: { communitySlug: w.slug, ...body },
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${staffToken}`,
        },
      });
      clean(path, answer.status, answer.text);
    }
  });

  it("finds no note in the app's reads of the signed-in adult", async () => {
    for (const path of [
      "/api/mobile-app/family-members",
      "/api/mobile-app/certificate-history",
      "/api/mobile-app/rsvps",
    ]) {
      const answer = await h.call(w, "GET", path, { headers: appAuth });
      clean(path, answer.status, answer.text);
    }
  });
});
