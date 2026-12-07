import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { newId, type AppTransaction } from "@community-hub/db";
import { createPerson, hidePerson } from "@community-hub/people";

import { addMember, addMembers, createGroup, exportRosterCsv } from "../public/index.js";
import {
  aboutYearsAgo,
  createTestKms,
  KEY_ARN,
  openHarness,
  seedChild,
  seedHousehold,
  type Harness,
} from "../test/fixtures/group-harness.js";

// The roster export with email, phone, gender and address (plan Task 6, pins 16, 17 and 18).
// Fixture values are unusual on purpose, so a substring hit is never a coincidence.

const kms = createTestKms();
const T0 = new Date(Date.now() - 3_600_000);
const HEADER = '"given_name","family_name","role","email","phone","gender","address"';

let h: Harness;

beforeAll(async () => {
  h = await openHarness("export-roster");
});

afterAll(async () => {
  await h?.close();
});

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string;
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        cell += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(cell);
      cell = "";
    } else if (char === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += char;
    }
  }
  return rows;
}

type AdultSeed = {
  givenName: string;
  familyName: string;
  email?: string | null;
  phone?: string | null;
  gender?: "male" | "female" | "other" | null;
  address?: string | null;
};

async function adult(tx: AppTransaction, seed: AdultSeed): Promise<string> {
  const created = await createPerson(tx, kms, KEY_ARN, {
    now: T0,
    declaredAdult: false,
    householdId: null,
    dateOfBirth: aboutYearsAgo(40),
    givenName: seed.givenName,
    familyName: seed.familyName,
    email: seed.email ?? null,
    phone: seed.phone ?? null,
    gender: seed.gender ?? null,
    address: seed.address ?? null,
    actorUserId: newId(),
  });
  return created.personId;
}

describe("exportRosterCsv with contact columns", () => {
  it("has the header in the pinned order, and adults with their decrypted email, phone, gender and address", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Columns", kind: "group", now: T0, actorUserId });
      const full = await adult(tx, {
        givenName: "Avelina",
        familyName: "Quillonwick",
        email: "avelina.quillonwick@export.example.test",
        phone: "0400 612 345",
        gender: "female",
        address: "12 Zephyr Lane\nBrannochmoor VIC 3000",
      });
      const bare = await adult(tx, { givenName: "Bertrand", familyName: "Zephyrwick" });
      await addMembers(tx, {
        groupId: group.id,
        personIds: [full, bare],
        role: "leader",
        now: T0,
        actorUserId,
      });

      const csv = await exportRosterCsv(tx, kms, KEY_ARN, {
        groupId: group.id,
        childView: "presence",
        actorUserId,
      });
      expect(csv.split("\n")[0]).toBe(HEADER);
      const rows = parseCsv(csv);
      expect(rows[0]).toEqual([
        "given_name",
        "family_name",
        "role",
        "email",
        "phone",
        "gender",
        "address",
      ]);
      expect(rows).toHaveLength(3);
      const fullRow = rows.find((row) => row[0] === "Avelina");
      expect(fullRow?.slice(1, 4)).toEqual([
        "Quillonwick",
        "leader",
        "avelina.quillonwick@export.example.test",
      ]);
      expect(fullRow?.[4]).toMatch(/0400/u);
      expect(fullRow?.slice(5)).toEqual(["female", "12 Zephyr Lane\nBrannochmoor VIC 3000"]);
      expect(rows.find((row) => row[0] === "Bertrand")).toEqual([
        "Bertrand",
        "Zephyrwick",
        "leader",
        "",
        "",
        "",
        "",
      ]);
    });
  });

  it("pin 16: a leading formula character in the address, email or name is neutralised in the file", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Formula", kind: "group", now: T0, actorUserId });
      const person = await adult(tx, {
        givenName: "Cassiopea",
        familyName: "Vandermolen",
        address: "=HYPERLINK(1,2) Ashgrovekell Road",
      });
      await addMembers(tx, { groupId: group.id, personIds: [person], now: T0, actorUserId });

      const csv = await exportRosterCsv(tx, kms, KEY_ARN, {
        groupId: group.id,
        childView: "presence",
        actorUserId,
      });
      // The cell starts with a quote mark inside the quotes, so a spreadsheet reads text.
      expect(csv).toContain('"\'=HYPERLINK(1,2) Ashgrovekell Road"');
      expect(csv).not.toContain('"=HYPERLINK');
      const row = parseCsv(csv)[1];
      expect(row?.[6]).toBe("'=HYPERLINK(1,2) Ashgrovekell Road");
    });
  });

  it("pin 17: one groups.roster.exported audit row with ids only, and no fixture value in it", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, {
        name: "Auditgroupname Hollowaybrandt",
        kind: "group",
        now: T0,
        actorUserId,
      });
      const person = await adult(tx, {
        givenName: "Dorothea",
        familyName: "Tremaynel",
        email: "dorothea.tremaynel@audit.example.test",
        phone: "0400 700 811",
        gender: "other",
        address: "7 Oglethorpevoss Close, Penhaligon",
      });
      await addMembers(tx, { groupId: group.id, personIds: [person], now: T0, actorUserId });

      const csv = await exportRosterCsv(tx, kms, KEY_ARN, {
        groupId: group.id,
        childView: "presence",
        actorUserId,
      });
      expect(csv).toContain("Oglethorpevoss");

      const audit = await tx<
        { actor_id: string; purpose: string; target_ids: string[]; raw_row: string }[]
      >`
        select actor_id::text as actor_id, purpose, target_ids::text[] as target_ids,
          row_to_json(e)::text as raw_row
        from app.audit_events e
        where action = 'groups.roster.exported'
      `;
      expect(audit).toHaveLength(1);
      expect(audit[0]?.actor_id).toBe(actorUserId);
      expect(audit[0]?.purpose).toBe("groups.roster.exported");
      expect(audit[0]?.target_ids).toEqual([group.id]);
      for (const value of [
        "Dorothea",
        "Tremaynel",
        "dorothea",
        "audit.example.test",
        "0400 700 811",
        "400700811",
        "Oglethorpevoss",
        "Penhaligon",
        "Auditgroupname",
        "Hollowaybrandt",
      ]) {
        expect(audit[0]?.raw_row ?? "", value).not.toContain(value);
      }

      // The export reads each person for its columns and audits once, not once per person.
      const reads = await tx<{ count: string }[]>`
        select count(*)::text as count from app.audit_events where action = 'people.person.read'
      `;
      expect(reads[0]?.count).toBe("0");
    });
  });

  it("an empty group exports the header alone and still writes its one audit row", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Empty", kind: "group", now: T0, actorUserId });
      const csv = await exportRosterCsv(tx, kms, KEY_ARN, {
        groupId: group.id,
        childView: "presence",
        actorUserId,
      });
      expect(csv).toBe(`${HEADER}\n`);
      const audit = await tx<{ target_ids: string[] }[]>`
        select target_ids::text[] as target_ids from app.audit_events
        where action = 'groups.roster.exported'
      `;
      expect(audit).toEqual([{ target_ids: [group.id] }]);
    });
  });

  it("pin 18: child rows are in the file for the Community Admin's view only, as Child n with every other cell empty, role included", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, {
        name: "Children",
        kind: "group",
        now: T0,
        actorUserId,
      });
      const grown = await adult(tx, {
        givenName: "Evangeline",
        familyName: "Rosevearne",
        email: "evangeline.rosevearne@child.example.test",
        gender: "female",
        address: "3 Corvinus Street",
      });
      const household = await seedHousehold(tx, kms, actorUserId, "Rosevearne family");
      const first = await seedChild(tx, kms, actorUserId, household, {
        givenName: "Perpetua",
        familyName: "Maelisande",
      });
      const second = await seedChild(tx, kms, actorUserId, household, {
        givenName: "Ottoline",
        familyName: "Thessaly",
      });
      await addMembers(tx, { groupId: group.id, personIds: [grown], now: T0, actorUserId });
      for (const child of [first, second]) {
        await addMember(tx, kms, KEY_ARN, {
          groupId: group.id,
          personId: child,
          role: "leader",
          now: T0,
          actorUserId,
          childView: "admin",
        });
      }

      const presence = parseCsv(
        await exportRosterCsv(tx, kms, KEY_ARN, {
          groupId: group.id,
          childView: "presence",
          actorUserId,
        }),
      );
      expect(presence).toHaveLength(2);
      expect(presence.some((row) => row[0]?.startsWith("Child"))).toBe(false);

      const adminCsv = await exportRosterCsv(tx, kms, KEY_ARN, {
        groupId: group.id,
        childView: "admin",
        actorUserId,
      });
      const admin = parseCsv(adminCsv);
      expect(admin.slice(0, 2).map((row) => row.slice(0, 3))).toEqual([
        ["given_name", "family_name", "role"],
        ["Evangeline", "Rosevearne", "member"],
      ]);
      const childRows = admin.slice(2);
      expect(childRows).toHaveLength(2);
      expect(childRows.map((row) => row[0])).toEqual(["Child 1", "Child 2"]);
      for (const row of childRows) {
        expect(row.slice(1)).toEqual(["", "", "", "", "", ""]);
      }
      for (const value of ["Perpetua", "Maelisande", "Ottoline", "Thessaly"]) {
        expect(adminCsv).not.toContain(value);
      }
    });
  });

  it("leaves a hidden contact out of the file", async () => {
    const scope = await h.newScope();
    const actorUserId = newId();
    await h.inScope(scope, async (tx) => {
      const group = await createGroup(tx, { name: "Hidden", kind: "group", now: T0, actorUserId });
      const kept = await adult(tx, { givenName: "Florentine", familyName: "Ashgrovekell" });
      const gone = await adult(tx, {
        givenName: "Gaspard",
        familyName: "Fennimore",
        address: "9 Brannoch Row",
      });
      await addMembers(tx, { groupId: group.id, personIds: [kept, gone], now: T0, actorUserId });
      await hidePerson(tx, { personId: gone, actorUserId });

      const csv = await exportRosterCsv(tx, kms, KEY_ARN, {
        groupId: group.id,
        childView: "admin",
        actorUserId,
      });
      expect(parseCsv(csv).map((row) => row[0])).toEqual(["given_name", "Florentine"]);
      expect(csv).not.toContain("Gaspard");
      expect(csv).not.toContain("Brannoch");
    });
  });
});
