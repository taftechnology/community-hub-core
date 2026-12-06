import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { KmsPort } from "@community-hub/crypto";
import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  type AppTransaction,
} from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";

import {
  activeGroupsForPersons,
  addMember,
  archiveGroup,
  createGroup,
  groupLeaderFact,
  GroupsError,
  listMembers,
  personIdsInGroup,
  removeMember,
  setMemberRole,
} from "../public/index.js";
import { cleanScope, loadRuntime, roleUrl } from "../test/fixtures/real-scope.js";
import { createSyntheticScopes } from "../test/fixtures/scopes.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const REQUEST_ID = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-10-11T00:00:00+11:00");

function createTestKms(): KmsPort {
  const store = new Map<string, Uint8Array>();
  return {
    async generateDataKey(keyId, context) {
      void keyId;
      void context;
      const secret = crypto.getRandomValues(new Uint8Array(32));
      const blob = crypto.getRandomValues(new Uint8Array(32));
      store.set(Buffer.from(blob).toString("hex"), new Uint8Array(secret));
      return { plaintext: new Uint8Array(secret), blob };
    },
    async decrypt(keyId, blob, context) {
      void keyId;
      void context;
      const key = Buffer.from(blob).toString("hex");
      const secret = store.get(key);
      if (!secret) {
        throw new Error("key not found in test kms");
      }
      return new Uint8Array(secret);
    },
  };
}

beforeAll(async () => {
  const runtime = loadRuntime();
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

async function createTestScope(platform: ReturnType<typeof createPlaintextPlatformSql>): Promise<{
  orgId: string;
  communityId: string;
}> {
  const orgId = newId();
  const communityId = newId();
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.organisations (id, slug, region, kind)
      values (${orgId}, ${`scope-${orgId}`}, 'au', 'implicit')
    `;
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`comm-${communityId}`}, 'au')
    `;
  });
  return { orgId, communityId };
}

async function createCommunityInOrg(
  platform: ReturnType<typeof createPlaintextPlatformSql>,
  orgId: string,
): Promise<string> {
  const communityId = newId();
  await platform.begin(async (tx) => {
    await tx`
      insert into platform.communities (id, organisation_id, slug, region)
      values (${communityId}, ${orgId}, ${`comm-${communityId}`}, 'au')
    `;
  });
  return communityId;
}

describe("group members and leader fact", () => {
  it("removes a member (pin 3)", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createTestKms();
    const scope = await createTestScope(platform);
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        let groupId = "";
        let personId = "";

        await withAppTransaction(app, scope, async (tx) => {
          const group = await createGroup(tx, {
            name: "Choir",
            kind: "ministry",
            now: NOW,
            actorUserId,
          });
          groupId = group.id;

          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Alice",
            familyName: "Singer",
            email: null,
            phone: null,
            actorUserId,
          });
          personId = person.personId;

          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId,
            personId,
            now: NOW,
            actorUserId,
          });
        });

        // Verify row exists in app.group_members
        const rowsBefore = await directSql<
          { person_id: string }[]
        >`select person_id::text from app.group_members where group_id = ${groupId}::uuid and person_id = ${personId}::uuid and org_id = ${scope.orgId}::uuid`;
        expect(rowsBefore).toHaveLength(1);

        // Delete the member using removeMember
        await withAppTransaction(app, scope, async (tx) => {
          const removed = await removeMember(tx, {
            childView: "presence",
            groupId,
            personId,
            now: NOW,
            actorUserId,
          });
          expect(removed).toBe(true);

          // Verify row is deleted
          const rowsAfter = await tx<
            { person_id: string }[]
          >`select person_id::text from app.group_members where group_id = ${groupId}::uuid and person_id = ${personId}::uuid`;
          expect(rowsAfter).toHaveLength(0);

          // Verify groups.member.removed audit event
          const auditRows = await tx<{ action: string; target_ids: string[]; actor_id: string }[]>`
            select action, target_ids::text[] as target_ids, actor_id::text as actor_id
            from app.audit_events
            where action = 'groups.member.removed'
              and org_id = ${scope.orgId}::uuid
          `;
          expect(auditRows).toHaveLength(1);
          expect(auditRows[0]?.target_ids).toEqual([groupId, personId]);
          expect(auditRows[0]?.actor_id).toBe(actorUserId);
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("two communities in one organisation see only their own members (pin 4)", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createTestKms();

    const scope1 = await createTestScope(platform);
    const comm2Id = await createCommunityInOrg(platform, scope1.orgId);
    const scope2 = { orgId: scope1.orgId, communityId: comm2Id };
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        let group1Id = "";
        let group2Id = "";
        let person1Id = "";
        let person2Id = "";

        await withAppTransaction(app, scope1, async (tx) => {
          const g1 = await createGroup(tx, {
            name: "Comm1 Group",
            kind: "group",
            now: NOW,
            actorUserId,
          });
          group1Id = g1.id;
          const p1 = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Person",
            familyName: "One",
            email: null,
            phone: null,
            actorUserId,
          });
          person1Id = p1.personId;
          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group1Id,
            personId: person1Id,
            now: NOW,
            actorUserId,
          });
        });

        await withAppTransaction(app, scope2, async (tx) => {
          const g2 = await createGroup(tx, {
            name: "Comm2 Group",
            kind: "group",
            now: NOW,
            actorUserId,
          });
          group2Id = g2.id;
          const p2 = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Person",
            familyName: "Two",
            email: null,
            phone: null,
            actorUserId,
          });
          person2Id = p2.personId;
          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group2Id,
            personId: person2Id,
            now: NOW,
            actorUserId,
          });
        });

        // Under scope1, listMembers for group1 sees person1
        await withAppTransaction(app, scope1, async (tx) => {
          const m1 = await listMembers(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group1Id,
            actorUserId,
          });
          expect(m1.members).toHaveLength(1);
          expect(m1.members[0]?.personId).toBe(person1Id);

          // Under scope1, group2 is not found
          await expect(
            listMembers(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: group2Id,
              actorUserId,
            }),
          ).rejects.toBeInstanceOf(GroupsError);

          // Direct select under scope1 only sees group1's member
          const rlsRows = await tx<
            { group_id: string }[]
          >`select group_id::text from app.group_members`;
          expect(rlsRows.map((r) => r.group_id)).toEqual([group1Id]);
        });

        // Under scope2, listMembers for group2 sees person2
        await withAppTransaction(app, scope2, async (tx) => {
          const m2 = await listMembers(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group2Id,
            actorUserId,
          });
          expect(m2.members).toHaveLength(1);
          expect(m2.members[0]?.personId).toBe(person2Id);

          const rlsRows = await tx<
            { group_id: string }[]
          >`select group_id::text from app.group_members`;
          expect(rlsRows.map((r) => r.group_id)).toEqual([group2Id]);
        });
      });
    } finally {
      await cleanScope(directSql, scope1);
      await cleanScope(directSql, scope2);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("rejects a person from another community or organisation with person_not_found (pin 17)", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createTestKms();

    const scopeA = await createTestScope(platform);
    const commA2Id = await createCommunityInOrg(platform, scopeA.orgId);
    const scopeA2 = { orgId: scopeA.orgId, communityId: commA2Id };
    const scopeB = await createTestScope(platform);
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        let groupAId = "";
        let personA2Id = "";
        let personBId = "";

        await withAppTransaction(app, scopeA, async (tx) => {
          const g = await createGroup(tx, {
            name: "Parish Council",
            kind: "ministry",
            now: NOW,
            actorUserId,
          });
          groupAId = g.id;
        });

        await withAppTransaction(app, scopeA2, async (tx) => {
          const p = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Other",
            familyName: "Comm",
            email: null,
            phone: null,
            actorUserId,
          });
          personA2Id = p.personId;
        });

        await withAppTransaction(app, scopeB, async (tx) => {
          const p = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Other",
            familyName: "Org",
            email: null,
            phone: null,
            actorUserId,
          });
          personBId = p.personId;
        });

        await withAppTransaction(app, scopeA, async (tx) => {
          // Person in another community of same org
          await expect(
            addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: groupAId,
              personId: personA2Id,
              now: NOW,
              actorUserId,
            }),
          ).rejects.toMatchObject({ message: "person_not_found" });

          // Person in another organisation
          await expect(
            addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: groupAId,
              personId: personBId,
              now: NOW,
              actorUserId,
            }),
          ).rejects.toMatchObject({ message: "person_not_found" });

          // Non-existent person UUID
          await expect(
            addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: groupAId,
              personId: newId(),
              now: NOW,
              actorUserId,
            }),
          ).rejects.toMatchObject({ message: "person_not_found" });
        });
      });
    } finally {
      await cleanScope(directSql, scopeA);
      await cleanScope(directSql, scopeA2);
      await cleanScope(directSql, scopeB);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("rejects member changes on an archived group (pin 18)", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createTestKms();
    const scope = await createTestScope(platform);
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        let groupId = "";
        let person1Id = "";
        let person2Id = "";

        await withAppTransaction(app, scope, async (tx) => {
          const g = await createGroup(tx, {
            name: "Archived Group",
            kind: "group",
            now: NOW,
            actorUserId,
          });
          groupId = g.id;

          const p1 = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Member",
            familyName: "One",
            email: null,
            phone: null,
            actorUserId,
          });
          person1Id = p1.personId;

          const p2 = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Member",
            familyName: "Two",
            email: null,
            phone: null,
            actorUserId,
          });
          person2Id = p2.personId;

          // Add p1 before archiving
          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId,
            personId: person1Id,
            now: NOW,
            actorUserId,
          });

          // Archive the group
          await archiveGroup(tx, groupId, { now: NOW, actorUserId });
        });

        await withAppTransaction(app, scope, async (tx) => {
          // Attempt addMember on archived group
          await expect(
            addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId,
              personId: person2Id,
              now: NOW,
              actorUserId,
            }),
          ).rejects.toMatchObject({ message: "group_archived" });

          // Attempt removeMember on archived group
          await expect(
            removeMember(tx, {
              childView: "presence",
              groupId,
              personId: person1Id,
              now: NOW,
              actorUserId,
            }),
          ).rejects.toMatchObject({ message: "group_archived" });

          // Attempt setMemberRole on archived group
          await expect(
            setMemberRole(tx, {
              childView: "presence",
              groupId,
              personId: person1Id,
              role: "leader",
              now: NOW,
              actorUserId,
            }),
          ).rejects.toMatchObject({ message: "group_archived" });
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("groupLeaderFact is true only for a leader of that group (pin 19)", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createTestKms();
    const scope = await createTestScope(platform);
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        let group1Id = "";
        let group2Id = "";
        let leader1Id = "";
        let member1Id = "";
        let leader2Id = "";

        await withAppTransaction(app, scope, async (tx) => {
          const g1 = await createGroup(tx, {
            name: "Ministry Alpha",
            kind: "ministry",
            now: NOW,
            actorUserId,
          });
          group1Id = g1.id;

          const g2 = await createGroup(tx, {
            name: "Ministry Beta",
            kind: "ministry",
            now: NOW,
            actorUserId,
          });
          group2Id = g2.id;

          const pLeader1 = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Lead",
            familyName: "Alpha",
            email: null,
            phone: null,
            actorUserId,
          });
          leader1Id = pLeader1.personId;

          const pMember1 = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Member",
            familyName: "Alpha",
            email: null,
            phone: null,
            actorUserId,
          });
          member1Id = pMember1.personId;

          const pLeader2 = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Lead",
            familyName: "Beta",
            email: null,
            phone: null,
            actorUserId,
          });
          leader2Id = pLeader2.personId;

          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group1Id,
            personId: leader1Id,
            role: "leader",
            now: NOW,
            actorUserId,
          });

          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group1Id,
            personId: member1Id,
            role: "member",
            now: NOW,
            actorUserId,
          });

          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group2Id,
            personId: leader2Id,
            role: "leader",
            now: NOW,
            actorUserId,
          });

          // Leader of group 1 returns true
          expect(await groupLeaderFact(tx, group1Id, leader1Id)).toBe(true);

          // Member of group 1 returns false
          expect(await groupLeaderFact(tx, group1Id, member1Id)).toBe(false);

          // Leader of group 2 checked against group 1 returns false
          expect(await groupLeaderFact(tx, group1Id, leader2Id)).toBe(false);

          // Unknown person returns false
          expect(await groupLeaderFact(tx, group1Id, newId())).toBe(false);
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("rejects adding an existing member with already_member", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createTestKms();
    const scope = await createTestScope(platform);
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, scope, async (tx) => {
          const group = await createGroup(tx, {
            name: "Youth Group",
            kind: "group",
            now: NOW,
            actorUserId,
          });
          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Sam",
            familyName: "Smith",
            email: null,
            phone: null,
            actorUserId,
          });

          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            personId: person.personId,
            now: NOW,
            actorUserId,
          });

          await expect(
            addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: group.id,
              personId: person.personId,
              now: NOW,
              actorUserId,
            }),
          ).rejects.toMatchObject({ message: "already_member" });
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("returns false when removing a non-member and writes no audit event", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const scope = await createTestScope(platform);
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, scope, async (tx) => {
          const group = await createGroup(tx, {
            name: "Altar Guild",
            kind: "ministry",
            now: NOW,
            actorUserId,
          });

          const auditCountBefore = await tx<{ count: string }[]>`
            select count(*)::text as count from app.audit_events where action = 'groups.member.removed'
          `;

          const removed = await removeMember(tx, {
            childView: "presence",
            groupId: group.id,
            personId: newId(),
            now: NOW,
            actorUserId,
          });
          expect(removed).toBe(false);

          const auditCountAfter = await tx<{ count: string }[]>`
            select count(*)::text as count from app.audit_events where action = 'groups.member.removed'
          `;
          expect(auditCountAfter[0]?.count).toBe(auditCountBefore[0]?.count);
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("allows a minor to be added by a Community Admin; listMembers shows a label under admin and a count under presence", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createTestKms();
    const scope = await createTestScope(platform);
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, scope, async (tx) => {
          const group = await createGroup(tx, {
            name: "Sunday School",
            kind: "ministry",
            now: NOW,
            actorUserId,
          });

          const hh = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: "Smith Family",
            actorUserId,
          });

          const minor = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: hh.householdId,
            dateOfBirth: null,
            givenName: "Little",
            familyName: "Smith",
            email: null,
            phone: null,
            actorUserId,
          });

          const adult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: hh.householdId,
            dateOfBirth: null,
            givenName: "Big",
            familyName: "Smith",
            email: null,
            phone: null,
            actorUserId,
          });

          await addMember(tx, kms, KEY_ARN, {
            childView: "admin",
            groupId: group.id,
            personId: minor.personId,
            role: "member",
            now: NOW,
            actorUserId,
          });

          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            personId: adult.personId,
            role: "leader",
            now: new Date(NOW.getTime() + 1000),
            actorUserId,
          });

          // Under admin a minor is a row with a label, and no name key.
          const members = await listMembers(tx, kms, KEY_ARN, {
            childView: "admin",
            groupId: group.id,
            actorUserId,
          });

          expect(members.members).toHaveLength(2);
          expect(members.minorCount).toBe(1);

          // The adult's keys are unchanged. The minor has one more, the label: still no name keys!
          const adultKeys = ["addedAt", "isMinor", "personId", "role"];
          for (const m of members.members) {
            expect(Object.keys(m).sort()).toEqual(
              m.isMinor ? [...adultKeys, "label"].sort() : adultKeys,
            );
            expect(m).not.toHaveProperty("givenName");
            expect(m).not.toHaveProperty("familyName");
          }

          const minorEntry = members.members.find((m) => m.personId === minor.personId);
          expect(minorEntry).toBeDefined();
          expect(minorEntry?.isMinor).toBe(true);
          expect(minorEntry?.label).toBe("Child 1");
          expect(minorEntry?.role).toBe("member");

          const adultEntry = members.members.find((m) => m.personId === adult.personId);
          expect(adultEntry).toBeDefined();
          expect(adultEntry?.isMinor).toBe(false);
          expect(adultEntry?.role).toBe("leader");

          // Under presence the minor is only counted: no row, no id.
          const presence = await listMembers(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            actorUserId,
          });
          expect(presence.members.map((m) => m.personId)).toEqual([adult.personId]);
          expect(presence.minorCount).toBe(1);
          expect(JSON.stringify(presence)).not.toContain(minor.personId);

          // No people.person.read audit event was created
          const peopleAuditRows = await tx<{ count: string }[]>`
            select count(*)::text as count
            from app.audit_events
            where action = 'people.person.read'
              and org_id = ${scope.orgId}::uuid
          `;
          expect(Number(peopleAuditRows[0]?.count ?? "0")).toBe(0);
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("supports groups with zero leaders", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createTestKms();
    const scope = await createTestScope(platform);
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, scope, async (tx) => {
          const group = await createGroup(tx, {
            name: "Discussion Circle",
            kind: "group",
            now: NOW,
            actorUserId,
          });

          const p1 = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Peer",
            familyName: "One",
            email: null,
            phone: null,
            actorUserId,
          });

          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            personId: p1.personId,
            role: "member",
            now: NOW,
            actorUserId,
          });

          const members = await listMembers(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            actorUserId,
          });

          expect(members.members).toHaveLength(1);
          expect(members.members[0]?.role).toBe("member");
          expect(await groupLeaderFact(tx, group.id, p1.personId)).toBe(false);
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("updates member role with setMemberRole and writes audit event", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createTestKms();
    const scope = await createTestScope(platform);
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, scope, async (tx) => {
          const group = await createGroup(tx, {
            name: "Tech Team",
            kind: "ministry",
            now: NOW,
            actorUserId,
          });

          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Bob",
            familyName: "Builder",
            email: null,
            phone: null,
            actorUserId,
          });

          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            personId: person.personId,
            role: "member",
            now: NOW,
            actorUserId,
          });

          // Change role to leader
          await setMemberRole(tx, {
            childView: "presence",
            groupId: group.id,
            personId: person.personId,
            role: "leader",
            now: NOW,
            actorUserId,
          });

          expect(await groupLeaderFact(tx, group.id, person.personId)).toBe(true);

          const auditRows = await tx<{ action: string; target_ids: string[]; actor_id: string }[]>`
            select action, target_ids::text[] as target_ids, actor_id::text as actor_id
            from app.audit_events
            where action = 'groups.member.role_changed'
              and org_id = ${scope.orgId}::uuid
          `;
          expect(auditRows).toHaveLength(1);
          expect(auditRows[0]?.target_ids).toEqual([group.id, person.personId]);

          // Same role is a no-op with no audit
          await setMemberRole(tx, {
            childView: "presence",
            groupId: group.id,
            personId: person.personId,
            role: "leader",
            now: NOW,
            actorUserId,
          });

          const auditRowsAfter = await tx<{ count: string }[]>`
            select count(*)::text as count
            from app.audit_events
            where action = 'groups.member.role_changed'
              and org_id = ${scope.orgId}::uuid
          `;
          expect(auditRowsAfter[0]?.count).toBe("1");

          // Non-member throws person_not_found
          await expect(
            setMemberRole(tx, {
              childView: "presence",
              groupId: group.id,
              personId: newId(),
              role: "member",
              now: NOW,
              actorUserId,
            }),
          ).rejects.toMatchObject({ message: "person_not_found" });
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("writes audit events with target IDs only and no fixture names", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createTestKms();
    const scope = await createTestScope(platform);
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, scope, async (tx) => {
          const group = await createGroup(tx, {
            name: "Audit Group",
            kind: "group",
            now: NOW,
            actorUserId,
          });

          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "SecretGiven",
            familyName: "SecretFamily",
            email: null,
            phone: null,
            actorUserId,
          });

          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            personId: person.personId,
            role: "member",
            now: NOW,
            actorUserId,
          });

          const addedAudit = await tx<{ target_ids: string[]; payload: unknown }[]>`
            select target_ids::text[] as target_ids, null as payload
            from app.audit_events
            where action = 'groups.member.added'
              and org_id = ${scope.orgId}::uuid
          `;
          expect(addedAudit).toHaveLength(1);
          expect(addedAudit[0]?.target_ids).toEqual([group.id, person.personId]);

          // No fixture names appear anywhere in audit rows
          const allAuditRows = await tx<{ text_repr: string }[]>`
            select (action || ' ' || target_ids::text || ' ' || actor_id::text) as text_repr
            from app.audit_events
            where org_id = ${scope.orgId}::uuid
          `;
          for (const row of allAuditRows) {
            expect(row.text_repr).not.toContain("SecretGiven");
            expect(row.text_repr).not.toContain("SecretFamily");
          }
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("validates input UUIDs and throws invalid_input", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const kms = createTestKms();
    const scope = await createTestScope(platform);

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, scope, async (tx) => {
          // Non-UUID groupId
          await expect(
            addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: "bad-uuid",
              personId: newId(),
              now: NOW,
              actorUserId: newId(),
            }),
          ).rejects.toMatchObject({ message: "invalid_input" });

          // Non-UUID personId
          await expect(
            addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: newId(),
              personId: "bad-uuid",
              now: NOW,
              actorUserId: newId(),
            }),
          ).rejects.toMatchObject({ message: "invalid_input" });

          // Non-UUID actorUserId
          await expect(
            addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: newId(),
              personId: newId(),
              now: NOW,
              actorUserId: "bad-actor",
            }),
          ).rejects.toMatchObject({ message: "invalid_input" });

          // Invalid role
          await expect(
            addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: newId(),
              personId: newId(),
              role: "invalid-role" as never,
              now: NOW,
              actorUserId: newId(),
            }),
          ).rejects.toMatchObject({ message: "invalid_input" });

          // removeMember bad UUIDs
          await expect(
            removeMember(tx, {
              childView: "presence",
              groupId: "bad",
              personId: newId(),
              now: NOW,
              actorUserId: newId(),
            }),
          ).rejects.toMatchObject({ message: "invalid_input" });

          // setMemberRole bad UUIDs
          await expect(
            setMemberRole(tx, {
              childView: "presence",
              groupId: "bad",
              personId: newId(),
              role: "leader",
              now: NOW,
              actorUserId: newId(),
            }),
          ).rejects.toMatchObject({ message: "invalid_input" });

          // listMembers bad UUID
          await expect(
            listMembers(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: "bad",
              actorUserId: newId(),
            }),
          ).rejects.toMatchObject({ message: "invalid_input" });

          // groupLeaderFact bad UUID returns false
          expect(await groupLeaderFact(tx, "bad", newId())).toBe(false);
          expect(await groupLeaderFact(tx, newId(), "bad")).toBe(false);
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("two organisations see only their own group members and raw insert fails WITH CHECK (pin 5 members)", async () => {
    const runtime = loadRuntime();
    const appSql = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const scopes = createSyntheticScopes();
    const now = new Date("2026-05-11T12:00:00.000Z");
    const kms = createTestKms();
    const actorUserId = newId();

    try {
      let groupAId = "";
      let personAId = "";
      let groupBId = "";
      let personBId = "";

      // Set up group and member in Org A
      await withRequest({ requestId: newId() }, () =>
        withAppTransaction(appSql, scopes.orgA.community1, async (tx) => {
          const gA = await createGroup(tx, {
            name: "OrgA Group",
            kind: "ministry",
            now,
            actorUserId,
          });
          groupAId = gA.id;
          const pA = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Adult",
            familyName: "One",
            email: null,
            phone: null,
            actorUserId,
          });
          personAId = pA.personId;
          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: groupAId,
            personId: personAId,
            now,
            actorUserId,
          });
        }),
      );

      // Set up group and member in Org B (sharing same community UUID string)
      await withRequest({ requestId: newId() }, () =>
        withAppTransaction(appSql, scopes.orgB.community1, async (tx) => {
          const gB = await createGroup(tx, {
            name: "OrgB Group",
            kind: "ministry",
            now,
            actorUserId,
          });
          groupBId = gB.id;
          const pB = await createPerson(tx, kms, KEY_ARN, {
            now,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Adult",
            familyName: "Two",
            email: null,
            phone: null,
            actorUserId,
          });
          personBId = pB.personId;
          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: groupBId,
            personId: personBId,
            now,
            actorUserId,
          });
        }),
      );

      // Under Org A scope:
      // Raw select sees only Org A's rows
      await withRequest({ requestId: newId() }, () =>
        withAppTransaction(appSql, scopes.orgA.community1, async (tx) => {
          const rowsA = await tx<{ group_id: string; person_id: string }[]>`
            select group_id::text as group_id, person_id::text as person_id
            from app.group_members
          `;
          expect(rowsA).toEqual([{ group_id: groupAId, person_id: personAId }]);
        }),
      );

      // Raw insert with Org B's org_id is rejected by WITH CHECK under Org A's scope
      await expect(
        withRequest({ requestId: newId() }, () =>
          withAppTransaction(appSql, scopes.orgA.community1, async (tx) => {
            await tx`
              insert into app.group_members (
                org_id,
                community_id,
                group_id,
                person_id,
                role,
                added_at
              ) values (
                ${scopes.orgB.id}::uuid,
                ${scopes.orgA.community1.communityId}::uuid,
                ${groupBId}::uuid,
                ${personBId}::uuid,
                'member',
                ${now}
              )
            `;
          }),
        ),
      ).rejects.toThrow(/row-level security policy/i);

      // Under Org B scope:
      // Raw select sees only Org B's rows
      await withRequest({ requestId: newId() }, () =>
        withAppTransaction(appSql, scopes.orgB.community1, async (tx) => {
          const rowsB = await tx<{ group_id: string; person_id: string }[]>`
            select group_id::text as group_id, person_id::text as person_id
            from app.group_members
          `;
          expect(rowsB).toEqual([{ group_id: groupBId, person_id: personBId }]);
        }),
      );

      // Raw insert with Org A's org_id is rejected by WITH CHECK under Org B's scope
      await expect(
        withRequest({ requestId: newId() }, () =>
          withAppTransaction(appSql, scopes.orgB.community1, async (tx) => {
            await tx`
              insert into app.group_members (
                org_id,
                community_id,
                group_id,
                person_id,
                role,
                added_at
              ) values (
                ${scopes.orgA.id}::uuid,
                ${scopes.orgB.community1.communityId}::uuid,
                ${groupAId}::uuid,
                ${personAId}::uuid,
                'member',
                ${now}
              )
            `;
          }),
        ),
      ).rejects.toThrow(/row-level security policy/i);
    } finally {
      await directSql`delete from app.group_members where org_id in (${scopes.orgA.id}::uuid, ${scopes.orgB.id}::uuid)`.catch(
        () => {},
      );
      await directSql`delete from app.groups where org_id in (${scopes.orgA.id}::uuid, ${scopes.orgB.id}::uuid)`.catch(
        () => {},
      );
      await directSql`delete from app.persons where org_id in (${scopes.orgA.id}::uuid, ${scopes.orgB.id}::uuid)`.catch(
        () => {},
      );
      await appSql.end({ timeout: 1 });
      await directSql.end({ timeout: 1 });
    }
  });

  it("orders listMembers by added_at asc then person_id asc", async () => {
    const source = readFileSync(new URL("./members.ts", import.meta.url), "utf8");
    const orderMatch = source.match(/order\s+by\s+([\w\s,]+)/i);
    expect(orderMatch).not.toBeNull();
    const orderClause = orderMatch![1]!.trim().replace(/\s+/g, " ");
    expect(orderClause).toBe("added_at asc, person_id asc");

    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const scope = await createTestScope(platform);
    const kms = createTestKms();
    const actorUserId = newId();

    const t1 = new Date("2026-05-01T10:00:00.000Z");
    const t2 = new Date("2026-05-01T12:00:00.000Z");

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, scope, async (tx) => {
          const group = await createGroup(tx, {
            name: "Order Test Group",
            kind: "group",
            now: t1,
            actorUserId,
          });

          // Create three persons
          const p1 = await createPerson(tx, kms, KEY_ARN, {
            now: t1,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Person",
            familyName: "One",
            email: null,
            phone: null,
            actorUserId,
          });
          const p2 = await createPerson(tx, kms, KEY_ARN, {
            now: t1,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Person",
            familyName: "Two",
            email: null,
            phone: null,
            actorUserId,
          });
          const p3 = await createPerson(tx, kms, KEY_ARN, {
            now: t1,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Person",
            familyName: "Three",
            email: null,
            phone: null,
            actorUserId,
          });

          // Sort their IDs so we know pLow < pMid < pHigh
          const sorted = [p1.personId, p2.personId, p3.personId].sort();
          const [pLow, pMid, pHigh] = sorted as [string, string, string];

          // 1. Insert pHigh at t1
          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            personId: pHigh,
            now: t1,
            actorUserId,
          });

          // 2. Insert pMid at t1 (inserted second, but has lower personId than pHigh)
          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            personId: pMid,
            now: t1,
            actorUserId,
          });

          // 3. Insert pLow at t2 (inserted last, later added_at, but lowest personId)
          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            personId: pLow,
            now: t2,
            actorUserId,
          });

          const members = await listMembers(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            actorUserId,
          });

          expect(members.members.map((m) => m.personId)).toEqual([pMid, pHigh, pLow]);
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("addMember returns correct isMinor and defaults role to member", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const scope = await createTestScope(platform);
    const kms = createTestKms();
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, scope, async (tx) => {
          const group = await createGroup(tx, {
            name: "Result Test Group",
            kind: "group",
            now: NOW,
            actorUserId,
          });

          // Adult person
          const adult = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Adult",
            familyName: "Member",
            email: null,
            phone: null,
            actorUserId,
          });

          // Minor person (in a household)
          const household = await createHousehold(tx, kms, KEY_ARN, {
            now: NOW,
            label: "Test Household",
            actorUserId,
          });
          const minor = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: false,
            householdId: household.householdId,
            dateOfBirth: "2015-06-01",
            givenName: "Minor",
            familyName: "Member",
            email: null,
            phone: null,
            actorUserId,
          });

          // Call addMember with no role for adult
          const adultRes = await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            personId: adult.personId,
            now: NOW,
            actorUserId,
          });
          expect(adultRes.isMinor).toBe(false);
          expect(adultRes.role).toBe("member");

          // Call addMember with no role for minor
          const minorRes = await addMember(tx, kms, KEY_ARN, {
            childView: "admin",
            groupId: group.id,
            personId: minor.personId,
            now: NOW,
            actorUserId,
          });
          expect(minorRes.isMinor).toBe(true);
          expect(minorRes.role).toBe("member");
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  it("rejects removeMember and setMemberRole with null or non-UUID actor before making any change or audit row", async () => {
    const runtime = loadRuntime();
    const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    const app = createPlaintextAppSql(roleUrl(runtime, "app"));
    const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
    const scope = await createTestScope(platform);
    const kms = createTestKms();
    const actorUserId = newId();

    try {
      await withRequest({ requestId: REQUEST_ID }, async () => {
        await withAppTransaction(app, scope, async (tx) => {
          const group = await createGroup(tx, {
            name: "Actor Check Group",
            kind: "group",
            now: NOW,
            actorUserId,
          });

          const person = await createPerson(tx, kms, KEY_ARN, {
            now: NOW,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Actor",
            familyName: "Check",
            email: null,
            phone: null,
            actorUserId,
          });

          await addMember(tx, kms, KEY_ARN, {
            childView: "presence",
            groupId: group.id,
            personId: person.personId,
            role: "member",
            now: NOW,
            actorUserId,
          });

          // Test removeMember with null actor
          await expect(
            removeMember(tx, {
              childView: "presence",
              groupId: group.id,
              personId: person.personId,
              now: NOW,
              actorUserId: null as unknown as string,
            }),
          ).rejects.toMatchObject({ code: "invalid_input" });

          // Test removeMember with non-UUID actor
          await expect(
            removeMember(tx, {
              childView: "presence",
              groupId: group.id,
              personId: person.personId,
              now: NOW,
              actorUserId: "not-a-uuid",
            }),
          ).rejects.toMatchObject({ code: "invalid_input" });

          // Verify member row is UNCHANGED in database
          const memberRowsAfterRemove = await tx<{ role: string }[]>`
            select role from app.group_members
            where group_id = ${group.id}::uuid and person_id = ${person.personId}::uuid
          `;
          expect(memberRowsAfterRemove).toHaveLength(1);
          expect(memberRowsAfterRemove[0]?.role).toBe("member");

          // Verify no groups.member.removed audit events exist
          const removedAudit = await tx<{ count: string }[]>`
            select count(*)::text as count from app.audit_events
            where action = 'groups.member.removed'
          `;
          expect(Number(removedAudit[0]?.count ?? "0")).toBe(0);

          // Test setMemberRole with null actor
          await expect(
            setMemberRole(tx, {
              childView: "presence",
              groupId: group.id,
              personId: person.personId,
              role: "leader",
              now: NOW,
              actorUserId: null as unknown as string,
            }),
          ).rejects.toMatchObject({ code: "invalid_input" });

          // Test setMemberRole with non-UUID actor
          await expect(
            setMemberRole(tx, {
              childView: "presence",
              groupId: group.id,
              personId: person.personId,
              role: "leader",
              now: NOW,
              actorUserId: "not-a-uuid",
            }),
          ).rejects.toMatchObject({ code: "invalid_input" });

          // Verify member row still has role 'member' (UNCHANGED)
          const memberRowsAfterRole = await tx<{ role: string }[]>`
            select role from app.group_members
            where group_id = ${group.id}::uuid and person_id = ${person.personId}::uuid
          `;
          expect(memberRowsAfterRole).toHaveLength(1);
          expect(memberRowsAfterRole[0]?.role).toBe("member");

          // Verify no groups.member.role_changed audit events exist
          const roleAudit = await tx<{ count: string }[]>`
            select count(*)::text as count from app.audit_events
            where action = 'groups.member.role_changed'
          `;
          expect(Number(roleAudit[0]?.count ?? "0")).toBe(0);
        });
      });
    } finally {
      await cleanScope(directSql, scope);
      await directSql.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
    }
  });

  describe("personIdsInGroup and activeGroupsForPersons", () => {
    it("personIdsInGroup: an archived group returns no ids", async () => {
      const runtime = loadRuntime();
      const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
      const app = createPlaintextAppSql(roleUrl(runtime, "app"));
      const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
      const kms = createTestKms();
      const scope = await createTestScope(platform);
      const actorUserId = newId();

      try {
        await withRequest({ requestId: REQUEST_ID }, async () => {
          await withAppTransaction(app, scope, async (tx) => {
            const group = await createGroup(tx, {
              name: "Youth Ministry",
              kind: "ministry",
              now: NOW,
              actorUserId,
            });

            const person = await createPerson(tx, kms, KEY_ARN, {
              now: NOW,
              declaredAdult: true,
              householdId: null,
              dateOfBirth: null,
              givenName: "Youth",
              familyName: "Leader",
              email: null,
              phone: null,
              actorUserId,
            });

            await addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: group.id,
              personId: person.personId,
              now: NOW,
              actorUserId,
            });

            await archiveGroup(tx, group.id, {
              now: NOW,
              actorUserId,
            });

            const ids = await personIdsInGroup(tx, group.id, { childView: "presence" });
            expect(ids).toEqual([]);
          });
        });
      } finally {
        await cleanScope(directSql, scope);
        await directSql.end({ timeout: 1 });
        await platform.end({ timeout: 1 });
        await app.end({ timeout: 1 });
      }
    });

    it("personIdsInGroup and activeGroupsForPersons filter by org and community explicitly", async () => {
      const sqlCalls: string[] = [];
      const stubTx = vi.fn((strings: TemplateStringsArray) => {
        sqlCalls.push(strings.join("?"));
        return Promise.resolve([]);
      }) as unknown as AppTransaction;

      await personIdsInGroup(stubTx, "11111111-1111-4111-8111-111111111111", {
        childView: "presence",
      });
      await activeGroupsForPersons(stubTx, ["22222222-2222-4222-8222-222222222222"], {
        childView: "presence",
      });

      expect(sqlCalls.length).toBe(2);
      for (const sql of sqlCalls) {
        expect(sql).toContain("current_setting('app.org_id')");
        expect(sql).toContain("current_setting('app.community_id')");
      }
    });

    it("activeGroupsForPersons: returns only active groups by name", async () => {
      const runtime = loadRuntime();
      const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
      const app = createPlaintextAppSql(roleUrl(runtime, "app"));
      const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
      const kms = createTestKms();
      const scope = await createTestScope(platform);
      const actorUserId = newId();

      try {
        await withRequest({ requestId: REQUEST_ID }, async () => {
          await withAppTransaction(app, scope, async (tx) => {
            const gYouth = await createGroup(tx, {
              name: "Youth Group",
              kind: "group",
              now: NOW,
              actorUserId,
            });
            const gChoir = await createGroup(tx, {
              name: "Adult Choir",
              kind: "ministry",
              now: NOW,
              actorUserId,
            });
            const gBible = await createGroup(tx, {
              name: "Bible Study",
              kind: "group",
              now: NOW,
              actorUserId,
            });
            const gArchived = await createGroup(tx, {
              name: "Archived Group",
              kind: "group",
              now: NOW,
              actorUserId,
            });

            const p1 = await createPerson(tx, kms, KEY_ARN, {
              now: NOW,
              declaredAdult: true,
              householdId: null,
              dateOfBirth: null,
              givenName: "Person",
              familyName: "One",
              email: null,
              phone: null,
              actorUserId,
            });
            const p2 = await createPerson(tx, kms, KEY_ARN, {
              now: NOW,
              declaredAdult: true,
              householdId: null,
              dateOfBirth: null,
              givenName: "Person",
              familyName: "Two",
              email: null,
              phone: null,
              actorUserId,
            });
            const p3 = await createPerson(tx, kms, KEY_ARN, {
              now: NOW,
              declaredAdult: true,
              householdId: null,
              dateOfBirth: null,
              givenName: "Person",
              familyName: "Three",
              email: null,
              phone: null,
              actorUserId,
            });

            await addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: gYouth.id,
              personId: p1.personId,
              now: NOW,
              actorUserId,
            });
            await addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: gBible.id,
              personId: p1.personId,
              now: NOW,
              actorUserId,
            });
            await addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: gArchived.id,
              personId: p1.personId,
              now: NOW,
              actorUserId,
            });

            await addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: gChoir.id,
              personId: p2.personId,
              now: NOW,
              actorUserId,
            });

            await archiveGroup(tx, gArchived.id, {
              now: NOW,
              actorUserId,
            });

            const map = await activeGroupsForPersons(tx, [p1.personId, p2.personId, p3.personId], {
              childView: "presence",
            });

            expect(map.get(p1.personId)).toEqual([
              { id: gBible.id, name: "Bible Study", role: "member", colour: "blue" },
              { id: gYouth.id, name: "Youth Group", role: "member", colour: "blue" },
            ]);
            expect(map.get(p2.personId)).toEqual([
              { id: gChoir.id, name: "Adult Choir", role: "member", colour: "blue" },
            ]);
            expect(map.get(p3.personId)).toEqual([]);
          });
        });
      } finally {
        await cleanScope(directSql, scope);
        await directSql.end({ timeout: 1 });
        await platform.end({ timeout: 1 });
        await app.end({ timeout: 1 });
      }
    });

    it("personIdsInGroup: a group in another community of the same organisation returns no ids", async () => {
      const runtime = loadRuntime();
      const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
      const app = createPlaintextAppSql(roleUrl(runtime, "app"));
      const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
      const kms = createTestKms();

      const scope1 = await createTestScope(platform);
      const comm2Id = await createCommunityInOrg(platform, scope1.orgId);
      const scope2 = { orgId: scope1.orgId, communityId: comm2Id };
      const actorUserId = newId();

      try {
        await withRequest({ requestId: REQUEST_ID }, async () => {
          let comm2GroupId = "";

          await withAppTransaction(app, scope2, async (tx) => {
            const group = await createGroup(tx, {
              name: "Comm2 Group",
              kind: "group",
              now: NOW,
              actorUserId,
            });
            comm2GroupId = group.id;

            const person = await createPerson(tx, kms, KEY_ARN, {
              now: NOW,
              declaredAdult: true,
              householdId: null,
              dateOfBirth: null,
              givenName: "Comm2",
              familyName: "Member",
              email: null,
              phone: null,
              actorUserId,
            });

            await addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: comm2GroupId,
              personId: person.personId,
              now: NOW,
              actorUserId,
            });
          });

          await withAppTransaction(app, scope1, async (tx) => {
            const ids = await personIdsInGroup(tx, comm2GroupId, { childView: "presence" });
            expect(ids).toEqual([]);
          });
        });
      } finally {
        await cleanScope(directSql, scope1);
        await cleanScope(directSql, scope2);
        await directSql.end({ timeout: 1 });
        await platform.end({ timeout: 1 });
        await app.end({ timeout: 1 });
      }
    });

    it("personIdsInGroup: a group in another organisation returns no ids", async () => {
      const runtime = loadRuntime();
      const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
      const app = createPlaintextAppSql(roleUrl(runtime, "app"));
      const directSql = createPlaintextDirectSql(runtime.productOnlyUrl);
      const kms = createTestKms();

      const scope1 = await createTestScope(platform);
      const scope2 = await createTestScope(platform);
      const actorUserId = newId();

      try {
        await withRequest({ requestId: REQUEST_ID }, async () => {
          let org2GroupId = "";

          await withAppTransaction(app, scope2, async (tx) => {
            const group = await createGroup(tx, {
              name: "Org2 Group",
              kind: "group",
              now: NOW,
              actorUserId,
            });
            org2GroupId = group.id;

            const person = await createPerson(tx, kms, KEY_ARN, {
              now: NOW,
              declaredAdult: true,
              householdId: null,
              dateOfBirth: null,
              givenName: "Org2",
              familyName: "Member",
              email: null,
              phone: null,
              actorUserId,
            });

            await addMember(tx, kms, KEY_ARN, {
              childView: "presence",
              groupId: org2GroupId,
              personId: person.personId,
              now: NOW,
              actorUserId,
            });
          });

          await withAppTransaction(app, scope1, async (tx) => {
            const ids = await personIdsInGroup(tx, org2GroupId, { childView: "presence" });
            expect(ids).toEqual([]);
          });
        });
      } finally {
        await cleanScope(directSql, scope1);
        await cleanScope(directSql, scope2);
        await directSql.end({ timeout: 1 });
        await platform.end({ timeout: 1 });
        await app.end({ timeout: 1 });
      }
    });

    it("activeGroupsForPersons: empty input makes no query", async () => {
      const stubTx = vi.fn() as unknown as AppTransaction;
      const result = await activeGroupsForPersons(stubTx, [], { childView: "presence" });
      expect(result.size).toBe(0);
      expect(stubTx).not.toHaveBeenCalled();
    });
  });
});
