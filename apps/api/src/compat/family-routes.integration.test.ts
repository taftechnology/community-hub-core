import { createLocalKmsPort } from "@community-hub/crypto/testing";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { newId, withAppTransaction, type AppTransaction } from "@community-hub/db";
import { withRequest } from "@community-hub/kernel";
import {
  addFamilyMemberIn,
  createHousehold,
  createPerson,
  hideHousehold,
  linkGuardian,
} from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createGate } from "../gate.js";
import { KEY_ARN, REQUEST_ID, ZONE, createCompatHarness } from "../test-support/compat-harness.js";
import { TOO_MANY_MESSAGE } from "./router.js";
import { compatAuthRoutes } from "./auth-routes.js";
import {
  DAILY_LIMIT_MESSAGE,
  FAMILY_UNAVAILABLE_MESSAGE,
  compatFamilyRoutes,
} from "./family-routes.js";

// Task 4 of the mobile family members plan: the list, add and remove calls through the real routes,
// over a real database. Everything here is synthetic.

const h = createCompatHarness({
  createLocalKmsPort,
  createPlaintextDirectSql,
  createPlaintextAppSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
});

type W = Awaited<ReturnType<typeof h.world>>;

const UNAUTHENTICATED = { message: "Unauthenticated." };
const UNAUTHORIZED = { success: false, message: "Unauthorized" };
const NOT_IN_FAMILY = { success: false, message: "Member not found in your family" };
const NO_FAMILY = { success: false, message: "Family not found" };
const CONTACT_PARISH = "Please contact your parish to add this person.";
// The server's year is Sydney's, which is ahead of this machine's around New Year.
const THIS_YEAR = Number(
  new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", year: "numeric" }).format(
    new Date(),
  ),
);
const CHILD_YEAR = THIS_YEAR - 8;

async function inTenant<T>(w: W, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
  return withRequest({ requestId: REQUEST_ID }, () =>
    withAppTransaction(h.app, { orgId: w.orgId, communityId: w.communityId }, run),
  );
}

// Staff delete the family: it can still be restored, so it is hidden and not purged.
async function hideFamily(w: W, householdId: string | null): Promise<void> {
  await inTenant(w, async (tx) => {
    const home = await tx<{ version: number }[]>`
      select version from app.households where id = ${householdId as string}::uuid
    `;
    await hideHousehold(tx, {
      householdId: householdId as string,
      version: home[0]?.version ?? 1,
      actorUserId: newId(),
    });
  });
}

// The limit is tested once, on its own; a table of calls resets it between rows.
async function resetLimits(w: W): Promise<void> {
  await h.direct`delete from app.public_rate_limits where org_id = ${w.orgId}::uuid`;
}

// A signed-in parishioner, in a family of their own unless `family` is false.
async function parishioner(
  w: W,
  options: {
    family?: boolean;
    name?: [string, string];
    full?: boolean;
  } = {},
) {
  const name = options.name ?? ["Mary", "Quillfeather"];
  const email = h.address();
  const personId = await inTenant(w, async (tx) => {
    const householdId =
      options.family === false
        ? null
        : (
            await createHousehold(tx, h.kms, KEY_ARN, {
              now: new Date(),
              label: `${name[1]} Family`,
              actorUserId: null,
            })
          ).householdId;
    const made = await createPerson(tx, h.kms, KEY_ARN, {
      now: new Date(),
      declaredAdult: true,
      householdId,
      dateOfBirth: options.full === true ? "1980-05-17" : null,
      givenName: name[0],
      familyName: name[1],
      email,
      phone: options.full === true ? "0412345678" : null,
      gender: options.full === true ? "female" : null,
      address: options.full === true ? "1 Quill Lane, Sydney" : null,
      actorUserId: null,
      source: "manual",
    });
    return { personId: made.personId, householdId };
  });
  const { token, userId } = await h.signIn(w, email);
  return {
    email,
    personId: personId.personId,
    householdId: personId.householdId,
    token,
    userId,
    auth: { authorization: `Bearer ${token}` },
  };
}

const list = (w: W, m: { auth: Record<string, string> } | undefined, base = "/api") =>
  h.call(w, "GET", `${base}/mobile-app/family-members`, { headers: m?.auth ?? {} });
const addTo = (
  w: W,
  m: { auth: Record<string, string> } | undefined,
  body: unknown,
  base = "/api",
) =>
  h.call(w, "POST", `${base}/mobile-app/family-members/add`, {
    json: body,
    headers: m?.auth ?? {},
  });
const removeFrom = (
  w: W,
  m: { auth: Record<string, string> } | undefined,
  id: string,
  base = "/api",
) => h.call(w, "DELETE", `${base}/mobile-app/family-members/${id}`, { headers: m?.auth ?? {} });

type Row = {
  id: string;
  household_id: string | null;
  is_minor: boolean;
  age_basis: string;
  given_name: string | null;
  family_name: string | null;
  email: unknown;
  phone: unknown;
  address: unknown;
  birth_year: unknown;
  relationship: unknown;
  added_by_person_id: string | null;
  source: string;
};

async function people(w: W): Promise<Row[]> {
  return h.direct<Row[]>`
    select id::text, household_id::text, is_minor, age_basis, given_name, family_name, email,
      phone, address, birth_year, relationship, added_by_person_id::text, source
    from app.persons where org_id = ${w.orgId}::uuid order by created_at, id
  `;
}

async function denials(w: W) {
  return h.direct<{ purpose: string; target_ids: string[]; actor_id: string }[]>`
    select purpose, target_ids::text[] as target_ids, actor_id::text as actor_id
    from app.audit_events
    where org_id = ${w.orgId}::uuid and action = 'people.permission.denied'
    order by occurred_at, id
  `;
}

async function auditText(w: W): Promise<string> {
  const rows = await h.direct<{ t: string }[]>`
    select row_to_json(a)::text as t from app.audit_events a where org_id = ${w.orgId}::uuid
  `;
  return JSON.stringify(rows);
}

// Machine-made values hold digits by chance (a hash can hold "2018"), so they are taken out of
// the text before it is searched. Each is matched by its whole shape: a 64-character hex hash, a
// full uuid, a full timestamp with a time. A midnight timestamp stays, because a date of birth
// written that way is a leak. A bare date, a year, a phone and a name are never matched.
const HEX = "[0-9a-f]";
const HASH = new RegExp(`(?<!${HEX})${HEX}{64}(?!${HEX})`, "gi");
const UUID = new RegExp(
  `(?<!${HEX})${HEX}{8}-${HEX}{4}-${HEX}{4}-${HEX}{4}-${HEX}{12}(?!${HEX})`,
  "gi",
);
const TZ_SUFFIX = String.raw`(?:Z|[+-]\d{2}(?::?\d{2})?)?`;
const MIDNIGHT = String.raw`00:00:00(?:\.0+)?${TZ_SUFFIX}(?!\d)`;
const TIMESTAMP = new RegExp(
  String.raw`(?<!\d)\d{4}-\d{2}-\d{2}[T ](?!${MIDNIGHT})\d{2}:\d{2}:\d{2}(?:\.\d+)?${TZ_SUFFIX}(?!\d)`,
  "g",
);

function withoutMachineValues(text: string): string {
  return text.replace(HASH, "<hash>").replace(UUID, "<uuid>").replace(TIMESTAMP, "<time>");
}

type Added = {
  success: boolean;
  message: string;
  data: { id: string; name: string; relationship: string };
};

describe("compat family routes, real database", { timeout: 240_000 }, () => {
  beforeAll(async () => {
    await h.start();
    h.setRoutes([
      ...compatAuthRoutes(h.compatDeps, h.handlers),
      ...compatFamilyRoutes(h.compatDeps, h.handlers),
    ]);
  });
  afterAll(async () => {
    await h.stop();
  });

  it("lists the caller first with every own field, and another adult by name and relationship only", async () => {
    const w = await h.world("fm-list");
    const m = await parishioner(w, { full: true });
    const added = await addTo(
      w,
      m,
      {
        name: "Tom Quillfeather",
        relationship: "Spouse",
        email: "tom.quill@example.test",
        phone: "0498765432",
        gender: "Male",
        dob: "1979-01-02",
        address: "2 Quill Lane",
      },
      "/api/v1",
    );
    expect(added.status, added.text).toBe(200);
    for (const base of ["/api", "/api/v1"]) {
      const answer = await list(w, m, base);
      expect(answer.status).toBe(200);
      expect(answer.headers.get("cache-control")).toBe("no-store");
      const body = answer.json as {
        success: boolean;
        data: { family_id: string; family_name: string; members: Record<string, unknown>[] };
      };
      expect(body.success).toBe(true);
      expect(body.data.family_id).toBe(m.householdId);
      expect(body.data.family_name).toBe("Quillfeather Family");
      expect(body.data.members).toHaveLength(2);
      expect(Object.keys(body.data.members[0] ?? {}).sort()).toEqual(
        [
          "address",
          "avatar_initials",
          "dob",
          "email",
          "gender",
          "id",
          "name",
          "phone",
          "relationship",
        ].sort(),
      );
      expect(body.data.members[0]).toEqual({
        id: m.personId,
        name: "Mary Quillfeather",
        relationship: "Head of Household",
        email: m.email,
        phone: "0412345678",
        gender: "Female",
        dob: "1980-05-17",
        address: "1 Quill Lane, Sydney",
        avatar_initials: "MQ",
      });
      // Another adult: name, relationship and initials. Every other field is null.
      expect(body.data.members[1]).toEqual({
        id: (added.json as unknown as Added).data.id,
        name: "Tom Quillfeather",
        relationship: "Spouse",
        email: null,
        phone: null,
        gender: null,
        dob: null,
        address: null,
        avatar_initials: "TQ",
      });
      expect(answer.text).not.toContain("tom.quill");
      expect(answer.text).not.toContain("0498765432");
      expect(answer.text).not.toContain("1979-01-02");
    }
  });

  it("never lists a child, and answers a caller with no family as My Family with only themselves", async () => {
    const w = await h.world("fm-child");
    const m = await parishioner(w);
    const child = await addTo(w, m, {
      name: "Pip Quillfeather",
      relationship: "Son",
      birth_year: CHILD_YEAR,
      gender: "male",
    });
    expect(child.status, child.text).toBe(200);
    const answer = await list(w, m);
    const members = (answer.json as { data: { members: { name: string }[] } }).data.members;
    expect(members.map((x) => x.name)).toEqual(["Mary Quillfeather"]);
    expect(answer.text).not.toContain("Pip");

    const lone = await parishioner(w, { family: false, name: ["Lone", "Walker"] });
    const alone = await list(w, lone);
    expect(alone.status).toBe(200);
    const data = (alone.json as { data: Record<string, unknown> }).data;
    expect(data).not.toHaveProperty("family_id");
    expect(data.family_name).toBe("My Family");
    expect((data.members as unknown[]).length).toBe(1);

    // A family staff have deleted answers the same.
    const gone = await parishioner(w, { name: ["Dee", "Deleted"] });
    await addTo(w, gone, { name: "Tom Deleted", relationship: "Spouse" });
    await hideFamily(w, gone.householdId);
    const hidden = await list(w, gone);
    const hiddenData = (hidden.json as { data: Record<string, unknown> }).data;
    expect(hiddenData).not.toHaveProperty("family_id");
    expect(hiddenData.family_name).toBe("My Family");
    expect((hiddenData.members as unknown[]).length).toBe(1);
  });

  it("adds an adult with a name split at the last space, and a one-word name with a dash", async () => {
    const w = await h.world("fm-adult");
    const m = await parishioner(w);
    const split = await addTo(w, m, { name: "Anna van der Berg", relationship: "Parent" });
    expect(split.status, split.text).toBe(200);
    expect(split.headers.get("cache-control")).toBe("no-store");
    const body = split.json as unknown as Added;
    expect(body).toEqual({
      success: true,
      message: "Family member added successfully",
      data: { id: body.data.id, name: "Anna van der Berg", relationship: "Parent" },
    });
    const one = await addTo(w, m, { name: "Cher", relationship: "Other", is_child: false });
    expect((one.json as unknown as Added).data.name).toBe("Cher");
    const stored = await people(w);
    const anna = stored.find((r) => r.id === body.data.id);
    expect(anna).toMatchObject({
      given_name: "Anna van der",
      family_name: "Berg",
      is_minor: false,
      household_id: m.householdId,
      source: "mobile_app_family",
      added_by_person_id: m.personId,
    });
    const listed = (await list(w, m)).json as { data: { members: Record<string, unknown>[] } };
    expect(listed.data.members.map((x) => [x.name, x.relationship, x.avatar_initials])).toEqual([
      ["Mary Quillfeather", "Head of Household", "MQ"],
      ["Anna van der Berg", "Parent", "AVDB"],
      ["Cher", "Other", "C"],
    ]);
  });

  it("makes a family for a caller with none, and lets first_name and last_name win over name", async () => {
    const w = await h.world("fm-names");
    const m = await parishioner(w, { family: false });
    const made = await addTo(w, m, {
      name: "Wrong Name",
      first_name: "Anna Maria",
      last_name: "van der Berg",
      relationship: "Sibling",
      is_child: "0",
    });
    expect(made.status, made.text).toBe(200);
    expect((made.json as unknown as Added).data.name).toBe("Anna Maria van der Berg");
    const stored = await people(w);
    expect(stored.find((r) => r.id === (made.json as unknown as Added).data.id)).toMatchObject({
      given_name: "Anna Maria",
      family_name: "van der Berg",
    });
    const callerRow = stored.find((r) => r.id === m.personId);
    expect(callerRow?.household_id).not.toBeNull();
    const families = await h.direct<{ n: number }[]>`
      select count(*)::int as n from app.households where org_id = ${w.orgId}::uuid
    `;
    expect(families[0]?.n).toBe(1);
    const listed = (await list(w, m)).json as { data: { family_name: string } };
    expect(listed.data.family_name).toBe("Quillfeather Family");
    // Only one of them sent: the name is used.
    const half = await addTo(w, m, {
      name: "Tom Quill",
      first_name: "Only",
      relationship: "Spouse",
    });
    expect((half.json as unknown as Added).data.name).toBe("Tom Quill");
  });

  it("holds a child under the family's key with the parent as guardian, and ignores a child's email, phone and address", async () => {
    const w = await h.world("fm-kid");
    const m = await parishioner(w);
    const made = await addTo(w, m, {
      name: "Pip Quillfeather",
      relationship: "Son",
      birth_year: String(CHILD_YEAR),
      gender: "MALE",
      email: "not an email",
      phone: "x",
      address: 12345,
    });
    expect(made.status, made.text).toBe(200);
    const id = (made.json as unknown as Added).data.id;
    expect((made.json as unknown as Added).data).toEqual({
      id,
      name: "Pip Quillfeather",
      relationship: "Son",
    });
    const stored = (await people(w)).find((r) => r.id === id);
    expect(stored).toMatchObject({
      is_minor: true,
      age_basis: "birth_year",
      source: "mobile_app_family",
      household_id: m.householdId,
      added_by_person_id: m.personId,
      given_name: null,
      family_name: null,
      email: null,
      phone: null,
      address: null,
    });
    expect(stored?.birth_year).not.toBeNull();
    const links = await h.direct<
      {
        guardian_person_id: string;
        consent: boolean;
        pickup: boolean;
        view: boolean;
        manage: boolean;
      }[]
    >`
      select guardian_person_id::text, consent, pickup, view, manage
      from app.guardian_links where child_person_id = ${id}::uuid
    `;
    expect(links).toEqual([
      { guardian_person_id: m.personId, consent: true, pickup: false, view: true, manage: true },
    ]);
    // A child with a full date, too.
    const dated = await addTo(w, m, {
      name: "Rose Quillfeather",
      relationship: "Daughter",
      dob: `${CHILD_YEAR}-03-04`,
      is_child: false,
    });
    expect(dated.status, dated.text).toBe(200);
    expect(
      (await people(w)).find((r) => r.id === (dated.json as unknown as Added).data.id),
    ).toMatchObject({
      is_minor: true,
      age_basis: "date_of_birth",
    });
  });

  it("decides child or adult as the spec's table says", async () => {
    const w = await h.world("fm-table");
    const m = await parishioner(w);
    const status = async (body: Record<string, unknown>) => {
      await resetLimits(w);
      return (await addTo(w, m, { name: "Sam Quillfeather", ...body })).status;
    };
    const adultDate = `${THIS_YEAR - 40}-01-02`;
    expect(await status({ relationship: "Spouse", dob: adultDate })).toBe(200);
    expect(await status({ relationship: "Spouse", dob: adultDate, is_child: true })).toBe(422);
    expect(await status({ relationship: "Spouse", is_child: true })).toBe(422);
    expect(await status({ relationship: "Son" })).toBe(422);
    expect(await status({ relationship: "Other" })).toBe(422);
    expect(await status({ relationship: "Son", is_child: false })).toBe(200);
    expect(await status({ relationship: "Spouse" })).toBe(200);
    expect(await status({ relationship: "Son", birth_year: THIS_YEAR - 19 })).toBe(422);
    expect(await status({ relationship: "Son", birth_year: THIS_YEAR - 18 })).toBe(200);
    expect(await status({ relationship: "Son", birth_year: THIS_YEAR + 1 })).toBe(422);
    // A year says child, whatever the switch says.
    await resetLimits(w);
    const switched = await addTo(w, m, {
      name: "Kit Quillfeather",
      relationship: "Other",
      birth_year: CHILD_YEAR,
      is_child: false,
    });
    expect(switched.status).toBe(200);
    const stored = (await people(w)).find(
      (r) => r.id === (switched.json as unknown as Added).data.id,
    );
    expect(stored?.is_minor).toBe(true);
  });

  it("answers 422 with one message for each field that is wrong, and writes nothing", async () => {
    const w = await h.world("fm-422");
    const m = await parishioner(w);
    const base = { name: "Sam Quillfeather", relationship: "Spouse" };
    const cases: [string, Record<string, unknown>, Record<string, string[]>][] = [
      [
        "nothing",
        {},
        {
          name: ["The name field is required."],
          relationship: ["The relationship field is required."],
        },
      ],
      [
        "empty strings are missing",
        { name: "", relationship: "  " },
        {
          name: ["The name field is required."],
          relationship: ["The relationship field is required."],
        },
      ],
      [
        "unknown relationship",
        { ...base, relationship: "Cousin" },
        { relationship: ["The selected relationship is invalid."] },
      ],
      [
        "unknown gender",
        { ...base, gender: "robot" },
        { gender: ["The selected gender is invalid."] },
      ],
      ["name type", { ...base, name: 42 }, { name: ["The name field must be a string."] }],
      [
        "email",
        { ...base, email: "nobody" },
        { email: ["The email field must be a valid email address."] },
      ],
      ["phone", { ...base, phone: "12" }, { phone: ["The phone field format is invalid."] }],
      [
        "address type",
        { ...base, address: 7 },
        { address: ["The address field must be a string."] },
      ],
      [
        "bad date",
        { ...base, dob: "2020-13-45" },
        { dob: ["The dob field must be a valid date."] },
      ],
      [
        "future date",
        { ...base, dob: `${THIS_YEAR + 1}-01-01` },
        { dob: ["The dob field must be a date before or equal to today."] },
      ],
      [
        "child switch with an adult date",
        { ...base, dob: "1970-01-01", is_child: true },
        { is_child: ["This date of birth is not a child's."] },
      ],
      [
        "year needed",
        { ...base, relationship: "Son" },
        { birth_year: ["Enter the year of birth for anyone under 18."] },
      ],
      [
        "year type",
        { ...base, relationship: "Son", birth_year: "twenty" },
        { birth_year: ["The birth year field must be a four-digit year."] },
      ],
      [
        "year not a child's",
        { ...base, relationship: "Son", birth_year: 1950 },
        { birth_year: ["The birth year field must be a child's year of birth."] },
      ],
      [
        "year in the future",
        { ...base, relationship: "Son", birth_year: THIS_YEAR + 3 },
        { birth_year: ["The birth year field must not be in the future."] },
      ],
      [
        "is_child type",
        { ...base, is_child: "yes" },
        { is_child: ["The is child field must be true or false."] },
      ],
    ];
    for (const [label, body, errors] of cases) {
      await resetLimits(w);
      const answer = await addTo(w, m, body);
      expect(answer.status, `${label}: ${answer.text}`).toBe(422);
      expect(answer.json, label).toEqual({ success: false, message: "Validation error", errors });
      expect(answer.headers.get("cache-control"), label).toBe("no-store");
    }
    const raw = await h.call(w, "POST", "/api/mobile-app/family-members/add", {
      raw: "not json",
      headers: m.auth,
    });
    expect(raw.status).toBe(422);
    expect((await people(w)).length).toBe(1);
  });

  it("takes is_child as a boolean, 1, 0, '1' or '0', and a year as a number or four digits", async () => {
    const w = await h.world("fm-types");
    const m = await parishioner(w);
    const ok = async (body: Record<string, unknown>, minor: boolean) => {
      await resetLimits(w);
      const answer = await addTo(w, m, {
        name: "Sam Quillfeather",
        relationship: "Other",
        ...body,
      });
      expect(answer.status, `${JSON.stringify(body)}: ${answer.text}`).toBe(200);
      const row = (await people(w)).find((r) => r.id === (answer.json as unknown as Added).data.id);
      expect(row?.is_minor, JSON.stringify(body)).toBe(minor);
    };
    await ok({ is_child: false }, false);
    await ok({ is_child: 0 }, false);
    await ok({ is_child: "0" }, false);
    await ok({ is_child: true, birth_year: CHILD_YEAR }, true);
    await ok({ is_child: 1, birth_year: CHILD_YEAR }, true);
    await ok({ is_child: "1", birth_year: String(CHILD_YEAR) }, true);
    await ok(
      { is_child: "", birth_year: "", dob: "", email: "", is_child_x: 1, relationship: "Spouse" },
      false,
    );
    for (const bad of ["true", "yes", 2, [], {}]) {
      await resetLimits(w);
      const answer = await addTo(w, m, {
        name: "Sam Quillfeather",
        relationship: "Spouse",
        is_child: bad,
      });
      expect(answer.status, JSON.stringify(bad)).toBe(422);
    }
    for (const bad of ["201", "20155", 2015.5, true, []]) {
      await resetLimits(w);
      const answer = await addTo(w, m, {
        name: "Sam Quillfeather",
        relationship: "Son",
        birth_year: bad,
      });
      expect(answer.status, JSON.stringify(bad)).toBe(422);
    }
  });

  it("answers an add the same with and without a clashing email or phone, and changes the other contact not at all", async () => {
    const w = await h.world("fm-clash");
    const m = await parishioner(w);
    const other = await h.contact(w, {
      email: "taken.address@example.test",
      phone: "0411111111",
      name: ["Olive", "Other"],
    });
    const hidden = await h.contact(w, {
      email: "hidden.address@example.test",
      hidden: true,
      name: ["Hugh", "Hidden"],
    });
    const before = (await people(w)).find((r) => r.id === other);
    const shape = (answer: { json: Record<string, unknown> | null }) => {
      const body = answer.json as unknown as Added;
      return { ...body, data: { ...body.data, id: "ID" } };
    };
    const clean = await addTo(w, m, {
      name: "Sam Quillfeather",
      relationship: "Spouse",
      email: "free.address@example.test",
      phone: "0422222222",
    });
    const clashing = await addTo(w, m, {
      name: "Sam Quillfeather",
      relationship: "Spouse",
      email: "taken.address@example.test",
      phone: "0411111111",
    });
    const hiddenClash = await addTo(w, m, {
      name: "Sam Quillfeather",
      relationship: "Spouse",
      email: "hidden.address@example.test",
    });
    for (const answer of [clean, clashing, hiddenClash]) {
      expect(answer.status, answer.text).toBe(200);
    }
    expect(shape(clashing)).toEqual(shape(clean));
    expect(shape(hiddenClash)).toEqual(shape(clean));
    expect(Object.keys(clashing.json ?? {}).sort()).toEqual(Object.keys(clean.json ?? {}).sort());
    const after = await people(w);
    expect(after.find((r) => r.id === other)).toEqual(before);
    expect(after.find((r) => r.id === hidden)?.household_id).toBeNull();
    const added = after.find((r) => r.id === (clashing.json as unknown as Added).data.id);
    expect(added?.email).toBeNull();
    expect(added?.phone).toBeNull();
    expect(
      after.find((r) => r.id === (clean.json as unknown as Added).data.id)?.email,
    ).not.toBeNull();
    expect(clashing.text).not.toContain("taken.address");
  });

  it("answers 422 'contact your parish' for a child named in the family's name, and for a family staff deleted, and keeps nothing", async () => {
    const w = await h.world("fm-parish");
    const none = await parishioner(w, { family: false, name: ["Nora", "Blossom"] });
    const refused = await addTo(w, none, {
      name: "Family Blossom",
      relationship: "Son",
      birth_year: CHILD_YEAR,
    });
    expect(refused.status, refused.text).toBe(422);
    expect(refused.json).toEqual({
      success: false,
      message: "Validation error",
      errors: { name: [CONTACT_PARISH] },
    });
    // The refusal rolled back the family the add would have made.
    expect((await people(w)).filter((r) => r.household_id !== null)).toEqual([]);
    expect(
      (
        await h.direct<{ n: number }[]>`
          select count(*)::int as n from app.households where org_id = ${w.orgId}::uuid
        `
      )[0]?.n,
    ).toBe(0);

    const m = await parishioner(w);
    await hideFamily(w, m.householdId);
    const deleted = await addTo(w, m, { name: "Sam Quillfeather", relationship: "Spouse" });
    expect(deleted.status).toBe(422);
    expect(deleted.json).toEqual({
      success: false,
      message: "Validation error",
      errors: { name: [CONTACT_PARISH] },
    });
  });

  it("removes an adult and keeps the contact, on /api and /api/v1", async () => {
    const w = await h.world("fm-remove");
    const m = await parishioner(w);
    const tom = (
      (await addTo(w, m, { name: "Tom Quillfeather", relationship: "Spouse" }))
        .json as unknown as Added
    ).data.id;
    const ann = (
      (await addTo(w, m, { name: "Ann Quillfeather", relationship: "Parent" }))
        .json as unknown as Added
    ).data.id;
    const gone = await removeFrom(w, m, tom);
    expect(gone.status, gone.text).toBe(200);
    expect(gone.headers.get("cache-control")).toBe("no-store");
    expect(gone.json).toEqual({ success: true, message: "Family member removed successfully" });
    expect((await removeFrom(w, m, ann, "/api/v1")).status).toBe(200);
    const stored = await people(w);
    expect(stored.find((r) => r.id === tom)).toMatchObject({
      household_id: null,
      given_name: "Tom",
    });
    const again = await removeFrom(w, m, tom);
    expect(again.status).toBe(404);
    expect(again.json).toEqual(NOT_IN_FAMILY);
  });

  it("refuses yourself 403 and a guardian 409, answers anyone else alike, and the denial rows are kept", async () => {
    const w = await h.world("fm-refuse");
    const m = await parishioner(w);
    const tom = (
      (await addTo(w, m, { name: "Tom Quillfeather", relationship: "Spouse" }))
        .json as unknown as Added
    ).data.id;
    const child = (
      (await addTo(w, m, { name: "Pip Quillfeather", relationship: "Son", birth_year: CHILD_YEAR }))
        .json as unknown as Added
    ).data.id;
    await inTenant(w, (tx) =>
      linkGuardian(tx, {
        now: new Date(),
        householdId: m.householdId as string,
        guardianPersonId: tom,
        childPersonId: child,
        consent: true,
        pickup: false,
        view: true,
        manage: false,
        actorUserId: null,
      }),
    );
    const otherFamily = await parishioner(w, { name: ["Other", "Family"] });
    const stranger = otherFamily.personId;
    const mine = await removeFrom(w, m, m.personId);
    expect(mine.status).toBe(403);
    expect(mine.json).toEqual({
      success: false,
      message: "You cannot remove yourself from the family",
    });
    const guardian = await removeFrom(w, m, tom);
    expect(guardian.status).toBe(409);
    expect(guardian.json).toEqual({
      success: false,
      message: "This person cannot be removed in the app. Please contact your parish.",
    });
    expect(guardian.text).not.toMatch(/child|Pip/);
    const unknownId = newId();
    const answers = [
      await removeFrom(w, m, unknownId),
      await removeFrom(w, m, stranger),
      await removeFrom(w, m, child),
    ];
    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expect(answer.json).toEqual(NOT_IN_FAMILY);
      expect(answer.headers.get("cache-control")).toBe("no-store");
    }
    // A malformed id answers the same, before any session.
    for (const bad of ["not-an-id", "123"]) {
      const answer = await removeFrom(w, undefined, bad);
      expect(answer.status).toBe(404);
      expect(answer.json).toEqual(NOT_IN_FAMILY);
    }
    const stored = await people(w);
    expect(stored.find((r) => r.id === tom)?.household_id).toBe(m.householdId);
    expect(stored.find((r) => r.id === child)?.household_id).toBe(m.householdId);
    expect(stored.find((r) => r.id === stranger)?.household_id).toBe(otherFamily.householdId);
    // One ids-only denial row for each refusal that reached the family check, kept because the
    // refusal commits.
    const rows = await denials(w);
    expect(rows.map((r) => r.target_ids)).toEqual([
      [m.personId],
      [tom],
      [unknownId],
      [stranger],
      [child],
    ]);
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.actor_id === m.userId)).toBe(true);
    expect(JSON.stringify(rows)).not.toContain("Pip");
  });

  it("answers family not found for a caller with no family", async () => {
    const w = await h.world("fm-nofam");
    const m = await parishioner(w, { family: false });
    const answer = await removeFrom(w, m, newId());
    expect(answer.status).toBe(404);
    expect(answer.json).toEqual(NO_FAMILY);
    expect(await denials(w)).toHaveLength(1);
    const withFamily = await parishioner(w, { name: ["Dee", "Deleted"] });
    await hideFamily(w, withFamily.householdId);
    const second = await removeFrom(w, withFamily, newId());
    expect(second.status).toBe(404);
    expect(second.json).toEqual(NO_FAMILY);
  });

  it("answers 401 {message} for no token, a dead token and a token for another community, on every call", async () => {
    const a = await h.world("fm-auth-a");
    const b = await h.world("fm-auth-b");
    const email = h.address();
    await h.contact(a, { email });
    await h.contact(b, { email });
    const inA = await h.signIn(a, email);
    await h.signIn(b, email);
    const tokens: (Record<string, string> | undefined)[] = [
      undefined,
      { authorization: "Bearer not-a-token" },
      { authorization: `Bearer ${inA.token}` },
    ];
    for (const auth of tokens) {
      const who = auth === undefined ? undefined : { auth };
      for (const answer of [
        await list(b, who),
        await addTo(b, who, { name: "Sam Quill", relationship: "Spouse" }),
        await removeFrom(b, who, newId()),
      ]) {
        expect(answer.status).toBe(401);
        expect(answer.json).toEqual(UNAUTHENTICATED);
        expect(answer.headers.get("cache-control")).toBe("no-store");
      }
    }
    expect(await people(b)).toHaveLength(1);
  });

  it("answers 401 Unauthorized for a deactivated member and for a contact staff hid", async () => {
    const w = await h.world("fm-block");
    const m = await parishioner(w);
    await h.direct`
      update app.organisation_members set status = 'deactivated'
      where org_id = ${w.orgId}::uuid and user_id = ${m.userId}::uuid
    `;
    for (const answer of [
      await list(w, m),
      await addTo(w, m, { name: "Sam Quill", relationship: "Spouse" }),
      await removeFrom(w, m, newId()),
    ]) {
      expect(answer.status).toBe(401);
      expect(answer.json).toEqual(UNAUTHORIZED);
    }
    expect(await people(w)).toHaveLength(1);
  });

  it("answers 404 for a community without household records, and 401 for one without mobile listing", async () => {
    const noHouseholds = await h.world("fm-nohh", true, true, false);
    const m = await parishioner(noHouseholds, { family: false });
    for (const answer of [
      await list(noHouseholds, m),
      await addTo(noHouseholds, m, { name: "Sam Quill", relationship: "Spouse" }),
      await removeFrom(noHouseholds, m, newId()),
    ]) {
      expect(answer.status).toBe(404);
      expect(answer.json).toEqual({ success: false, message: FAMILY_UNAVAILABLE_MESSAGE });
    }
    expect(await people(noHouseholds)).toHaveLength(1);
    // Without mobile listing nobody can sign in, so there is no token.
    const noListing = await h.world("fm-noml", false, true, true);
    for (const answer of [
      await list(noListing, undefined),
      await addTo(noListing, undefined, { name: "Sam Quill", relationship: "Spouse" }),
    ]) {
      expect(answer.status).toBe(401);
    }
  });

  it("limits adds and removes to 10 a minute for each member together, and never a list", async () => {
    const w = await h.world("fm-rate");
    const m = await parishioner(w);
    const other = await parishioner(w, { name: ["Robin", "Rate"] });
    for (let n = 0; n < 6; n += 1) {
      const answer = await addTo(w, m, {
        name: `Sam${"x".repeat(n)} Quill`,
        relationship: "Spouse",
      });
      expect(answer.status, answer.text).toBe(200);
    }
    for (let n = 0; n < 4; n += 1) {
      expect((await removeFrom(w, m, newId())).status).toBe(404);
    }
    const over = await addTo(w, m, { name: "Over Quill", relationship: "Spouse" });
    expect(over.status).toBe(429);
    expect(over.json).toEqual({ success: false, message: TOO_MANY_MESSAGE });
    expect(over.headers.get("cache-control")).toBe("no-store");
    expect((await removeFrom(w, m, newId())).status).toBe(429);
    expect((await list(w, m)).status).toBe(200);
    // Another member of the same community has a limit of their own.
    expect((await addTo(w, other, { name: "Sam Rate", relationship: "Spouse" })).status).toBe(200);
    // The refused add made nobody.
    expect((await people(w)).filter((r) => r.given_name === "Over")).toEqual([]);
  });

  it("answers 429 for the 21st person one parishioner added in a day, removed ones included", async () => {
    const w = await h.world("fm-day");
    const m = await parishioner(w);
    await inTenant(w, async (tx) => {
      for (let n = 0; n < 20; n += 1) {
        await addFamilyMemberIn(tx, h.kms, KEY_ARN, {
          now: new Date(),
          actorUserId: m.userId,
          callerPersonId: m.personId,
          relationship: "Other",
          givenName: `Added${n}`,
          familyName: "Quillfeather",
          isChild: false,
        });
      }
    });
    const answer = await addTo(w, m, { name: "Twentyfirst Quill", relationship: "Spouse" });
    expect(answer.status).toBe(429);
    expect(answer.json).toEqual({ success: false, message: DAILY_LIMIT_MESSAGE });
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect((await people(w)).filter((r) => r.given_name === "Twentyfirst")).toEqual([]);
  });

  it("writes one ids-only audit row for an add and for a remove", async () => {
    const w = await h.world("fm-audit");
    const m = await parishioner(w);
    const added = (
      (await addTo(w, m, { name: "Tom Quillfeather", relationship: "Spouse" }))
        .json as unknown as Added
    ).data.id;
    await removeFrom(w, m, added);
    const rows = await h.direct<{ action: string; actor_id: string; target_ids: string[] }[]>`
      select action, actor_id::text as actor_id, target_ids::text[] as target_ids
      from app.audit_events
      where org_id = ${w.orgId}::uuid and action like 'people.family.%'
      order by occurred_at, id
    `;
    expect(rows).toEqual([
      {
        action: "people.family.member_added",
        actor_id: m.userId,
        target_ids: [m.householdId, added],
      },
      {
        action: "people.family.member_removed",
        actor_id: m.userId,
        target_ids: [m.householdId, added],
      },
    ]);
  });

  it("takes only hashes, uuids and full timestamps out of the text the canary searches", () => {
    // The hash that failed CI held "2018" by chance.
    const hash = "e48d6bfa4ace4ec39f3e93cc8400d710237ca8201801d7c5875e80c73b9e7d53";
    expect(hash).toContain("2018");
    expect(withoutMachineValues(`{"hash":"\\\\x${hash}","prev_hash":"${hash}"}`)).not.toContain(
      "2018",
    );
    const id = "01934a20-1801-7000-8000-000000002018";
    expect(withoutMachineValues(`{"id":"${id}"}`)).toBe('{"id":"<uuid>"}');
    expect(withoutMachineValues("2026-12-21T02:20:18.123456+00:00")).toBe("<time>");
    expect(withoutMachineValues("2026-12-21 02:20:18+00")).toBe("<time>");
    // What a leak would look like is kept.
    for (const leak of [
      "2018",
      "2018-06-07",
      "2018-06-07T00:00:00Z",
      "2018-06-07 00:00:00+00",
      "0477000111",
      "Zelda",
      "20180607",
      "1234567890abcdef",
    ]) {
      expect(withoutMachineValues(`x ${leak} y`)).toContain(leak);
    }
  });

  it("leaves no name, email, phone, address, date or year in a log line, an audit row or an error answer", async () => {
    const w = await h.world("fm-canary");
    const m = await parishioner(w);
    h.logs.length = 0;
    const answers = [
      await addTo(w, m, {
        name: "Zelda Canarychild",
        relationship: "Daughter",
        dob: `${CHILD_YEAR}-06-07`,
        gender: "Female",
        email: "canary.child@example.test",
        phone: "0477000111",
        address: "9 Canary Child Road",
      }),
      await addTo(w, m, {
        name: "Yara Canaryyear",
        relationship: "Son",
        birth_year: CHILD_YEAR - 1,
      }),
      await addTo(w, m, {
        name: "Xena Canaryadult",
        relationship: "Spouse",
        email: "canary.adult@example.test",
        phone: "0477000222",
        address: "7 Canary Adult Avenue",
        dob: "1971-02-03",
        gender: "Female",
      }),
      await addTo(w, m, {
        name: "Wanda Canarybad",
        relationship: "Spouse",
        email: "canary-bad-email",
        phone: "0477000333",
      }),
      await addTo(w, m, {
        name: "Vera Canaryfuture",
        relationship: "Son",
        birth_year: THIS_YEAR + 9,
      }),
    ];
    const listed = await list(w, m);
    const stored = await people(w);
    const target = stored.find((r) => r.given_name === "Xena")?.id as string;
    answers.push(await removeFrom(w, m, target));
    answers.push(await removeFrom(w, m, newId()));
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 422, 422, 200, 404]);
    const everything = withoutMachineValues(JSON.stringify([h.logs, await auditText(w)]));
    for (const secret of [
      "Zelda",
      "Yara",
      "Xena",
      "Wanda",
      "Canary",
      "canary",
      "0477000",
      `${CHILD_YEAR}-06-07`,
      "06-07",
      "1971",
      "Avenue",
      "Road",
      String(CHILD_YEAR),
      String(CHILD_YEAR - 1),
      m.email,
    ]) {
      expect(everything, secret).not.toContain(secret);
    }
    // An error answer never repeats what was sent.
    for (const answer of answers.slice(3, 5)) {
      expect(answer.text).not.toMatch(/canary|0477000/i);
    }
    expect(listed.status).toBe(200);
    // The route's own line names the pattern, never the path with an id.
    const lines = JSON.stringify(h.logs);
    expect(lines).toContain("/api/mobile-app/family-members/add");
    expect(lines).toContain("/api/mobile-app/family-members/{id}");
    expect(lines).not.toContain(target);
  });

  it("is served on community hosts only: the real gate answers 404 on the API hostname", async () => {
    const w = await h.world("fm-host");
    const m = await parishioner(w);
    const gate = createGate({
      hostnames: {
        api: "au.api.example.test",
        auth: "auth.au.example.test",
        webhooks: "webhooks.au.example.test",
        ops: "ops.au.example.test",
      },
      routes: compatFamilyRoutes(h.compatDeps, h.handlers),
      communityHostZone: ZONE,
      info: () => undefined,
    });
    const call = async (host: string, method: string, path: string, body?: unknown) =>
      gate({
        request: new Request(`https://api.test${path}`, {
          method,
          headers: {
            "x-community-hub-hostname": host,
            "content-type": "application/json",
            ...m.auth,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
        remoteAddress: "10.0.0.8",
      });
    const api = "au.api.example.test";
    expect((await call(api, "GET", "/api/mobile-app/family-members")).status).toBe(404);
    expect(
      (
        await call(api, "POST", "/api/mobile-app/family-members/add", {
          name: "A B",
          relationship: "Spouse",
        })
      ).status,
    ).toBe(404);
    expect((await call(api, "DELETE", `/api/mobile-app/family-members/${newId()}`)).status).toBe(
      404,
    );
    expect(await people(w)).toHaveLength(1);
    expect((await call(w.host, "GET", "/api/mobile-app/family-members")).status).toBe(200);
  });
});
