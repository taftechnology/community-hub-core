import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { decrypt, type Ciphertext } from "@community-hub/crypto";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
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
import { isAuditAction, isAuditPurpose } from "@community-hub/kernel/module";

import {
  createHousehold,
  createPastoralNote,
  createPerson,
  deletePastoralNote,
  hideHousehold,
  hidePerson,
  listPastoralNotes,
  moveAdult,
  restoreHousehold,
  restorePerson,
  updatePastoralNote,
  type PastoralNoteOwner,
} from "../public/index.js";
import { communityFieldKeys, householdFieldKeys } from "./person-keys.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};
type Scope = { orgId: string; communityId: string };

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);
const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const REQUEST_ID = "66666666-6666-4666-8666-666666666666";
const NOW = new Date("2026-12-30T10:00:00+11:00");
const LATER = new Date("2026-12-31T10:00:00+11:00");
const WRITER = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const MARKER = "Zebrafinch";

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function uuidToBytes(uuid: string): Uint8Array {
  return Uint8Array.from(Buffer.from(uuid.replaceAll("-", ""), "hex"));
}

describe("pastoral notes", () => {
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let migrator: ReturnType<typeof createPlaintextDirectSql>;
  const kms = createLocalKmsPort();

  beforeAll(async () => {
    const runtime = loadRuntime();
    const url = (role: "app" | "platform") =>
      `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;
    migrator = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(migrator);
    platform = createPlaintextPlatformSql(url("platform"));
    app = createPlaintextAppSql(url("app"));
  });

  afterAll(async () => {
    await app.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await migrator.end({ timeout: 1 });
  });

  async function tenant(orgId = newId()): Promise<Scope> {
    const communityId = newId();
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}, ${`pn-${orgId}`}, 'au', 'implicit')
        on conflict (id) do nothing
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${orgId}, ${`pn-${communityId}`}, 'au')
      `;
    });
    return { orgId, communityId };
  }

  function inScope<T>(scope: Scope, fn: (tx: AppTransaction) => Promise<T>): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, fn));
  }

  async function codeOf(work: Promise<unknown>): Promise<string> {
    try {
      await work;
      return "ok";
    } catch (error) {
      return (error as { code?: string }).code ?? String(error);
    }
  }

  async function family(scope: Scope): Promise<string> {
    const made = await inScope(scope, (tx) =>
      createHousehold(tx, kms, KEY_ARN, { now: NOW, label: null, actorUserId: null }),
    );
    return made.householdId;
  }

  async function person(
    scope: Scope,
    over: { householdId?: string | null; declaredAdult?: boolean } = {},
  ): Promise<string> {
    const made = await inScope(scope, (tx) =>
      createPerson(tx, kms, KEY_ARN, {
        now: NOW,
        declaredAdult: over.declaredAdult ?? true,
        householdId: over.householdId ?? null,
        dateOfBirth: null,
        givenName: "Synthetic",
        familyName: "Person",
        email: null,
        phone: null,
        actorUserId: null,
      }),
    );
    return made.personId;
  }

  const write = (scope: Scope, owner: PastoralNoteOwner, body = "A visit.", now = NOW) =>
    inScope(scope, (tx) =>
      createPastoralNote(tx, kms, KEY_ARN, { ...owner, body, actorUserId: WRITER, now }),
    );

  const read = (scope: Scope, owner: PastoralNoteOwner, cursor?: string) =>
    inScope(scope, (tx) =>
      listPastoralNotes(tx, kms, KEY_ARN, { ...owner, cursor, actorUserId: WRITER }),
    );

  const edit = (
    scope: Scope,
    owner: PastoralNoteOwner,
    noteId: string,
    version: number,
    actorUserId = WRITER,
    body = "Changed.",
  ) =>
    inScope(scope, (tx) =>
      updatePastoralNote(tx, kms, KEY_ARN, {
        ...owner,
        noteId,
        version,
        body,
        actorUserId,
        now: LATER,
      }),
    );

  const remove = (scope: Scope, owner: PastoralNoteOwner, noteId: string, actorUserId = WRITER) =>
    inScope(scope, (tx) => deletePastoralNote(tx, { ...owner, noteId, actorUserId }));

  const storedBody = async (noteId: string): Promise<Uint8Array> => {
    const [row] = await migrator<{ body: Uint8Array }[]>`
      select body from app.pastoral_notes where id = ${noteId}::uuid
    `;
    return row!.body;
  };

  // Rows that only fill the count: their text is never opened.
  async function fill(scope: Scope, householdId: string, count: number): Promise<void> {
    await migrator`
      insert into app.pastoral_notes
        (id, org_id, community_id, household_id, version, body, created_at, updated_at)
      select gen_random_uuid(), ${scope.orgId}::uuid, ${scope.communityId}::uuid,
        ${householdId}::uuid, 1, '\\x00'::bytea,
        ${NOW.toISOString()}::text::timestamptz, ${NOW.toISOString()}::text::timestamptz
      from generate_series(1, ${count})
    `;
  }

  it("registers its audit actions and purposes", () => {
    for (const verb of ["listed", "created", "updated", "deleted"]) {
      expect(isAuditAction(`people.pastoral_note.${verb}`), verb).toBe(true);
      expect(isAuditPurpose(`people.pastoral_note.${verb}`), verb).toBe(true);
    }
  });

  it("writes notes on a family and on an adult, newest first, with the writer and the times", async () => {
    const scope = await tenant();
    for (const owner of [
      { householdId: await family(scope) },
      { personId: await person(scope) },
    ] as PastoralNoteOwner[]) {
      const older = await write(scope, owner, "First line.\r\nSecond line.");
      const newer = await write(scope, owner, "Later.", LATER);
      expect(older.version).toBe(1);
      await expect(read(scope, owner)).resolves.toEqual({
        items: [
          {
            noteId: newer.noteId,
            version: 1,
            body: "Later.",
            authorUserId: WRITER,
            createdAt: LATER,
            updatedAt: LATER,
          },
          {
            noteId: older.noteId,
            version: 1,
            body: "First line.\nSecond line.",
            authorUserId: WRITER,
            createdAt: NOW,
            updatedAt: NOW,
          },
        ],
        nextCursor: null,
      });
    }
  });

  it("keeps the text sealed, a family's under its household key and an adult's under the community key", async () => {
    const scope = await tenant();
    const householdId = await family(scope);
    const personId = await person(scope, { householdId });
    const onFamily = await write(scope, { householdId }, MARKER);
    const onAdult = await write(scope, { personId }, MARKER);
    const cases = [
      { note: onFamily.noteId, right: "household", wrong: "community" },
      { note: onAdult.noteId, right: "community", wrong: "household" },
    ] as const;
    for (const { note, right, wrong } of cases) {
      const bytes = await storedBody(note);
      expect(Buffer.from(bytes).includes(MARKER)).toBe(false);
      const openWith = (which: "household" | "community") =>
        inScope(scope, async (tx) => {
          const keys =
            which === "household"
              ? await householdFieldKeys(tx, kms, KEY_ARN, householdId)
              : await communityFieldKeys(tx, kms, KEY_ARN);
          const plain = await decrypt(bytes as unknown as Ciphertext, async () => keys.enc, {
            tag: "chub/field/v1",
            label: "people.pastoral_note",
            rowId: uuidToBytes(note),
            communityId: uuidToBytes(scope.communityId),
          });
          return new TextDecoder().decode(plain);
        });
      await expect(openWith(right), right).resolves.toBe(MARKER);
      await expect(openWith(wrong), wrong).rejects.toThrow();
    }
  });

  it("lets only the writer change the words, and a refused change changes nothing", async () => {
    const scope = await tenant();
    const owner = { householdId: await family(scope) };
    const { noteId } = await write(scope, owner, "As written.");
    const before = await storedBody(noteId);
    expect(await codeOf(edit(scope, owner, noteId, 1, OTHER))).toBe("not_note_writer");
    expect(await storedBody(noteId)).toEqual(before);

    await expect(edit(scope, owner, noteId, 1)).resolves.toEqual({ noteId, version: 2 });
    const [note] = (await read(scope, owner)).items;
    expect(note).toMatchObject({
      body: "Changed.",
      version: 2,
      authorUserId: WRITER,
      createdAt: NOW,
      updatedAt: LATER,
    });

    await migrator`update app.pastoral_notes set author_user_id = null where id = ${noteId}::uuid`;
    expect(await codeOf(edit(scope, owner, noteId, 2))).toBe("not_note_writer");
    expect((await read(scope, owner)).items[0]?.authorUserId).toBeNull();
  });

  it("refuses a stale version and changes nothing", async () => {
    const scope = await tenant();
    const owner = { personId: await person(scope) };
    const { noteId } = await write(scope, owner);
    await edit(scope, owner, noteId, 1, WRITER, "Second.");
    expect(await codeOf(edit(scope, owner, noteId, 1, WRITER, "Third."))).toBe("conflict");
    expect((await read(scope, owner)).items).toMatchObject([{ body: "Second.", version: 2 }]);
  });

  it("lets anyone with the permission delete a note, for good", async () => {
    const scope = await tenant();
    const owner = { personId: await person(scope) };
    const { noteId } = await write(scope, owner);
    await expect(remove(scope, owner, noteId, OTHER)).resolves.toEqual({ noteId });
    expect((await read(scope, owner)).items).toEqual([]);
    expect(await codeOf(remove(scope, owner, noteId))).toBe("not_found");
    expect(await codeOf(edit(scope, owner, noteId, 1))).toBe("not_found");
  });

  it("reaches a note only through its own family or contact", async () => {
    const scope = await tenant();
    const owner = { householdId: await family(scope) };
    const { noteId } = await write(scope, owner);
    for (const other of [
      { householdId: await family(scope) },
      { personId: await person(scope) },
    ] as PastoralNoteOwner[]) {
      expect(await codeOf(edit(scope, other, noteId, 1))).toBe("not_found");
      expect(await codeOf(remove(scope, other, noteId))).toBe("not_found");
      expect((await read(scope, other)).items).toEqual([]);
    }
    expect((await read(scope, owner)).items).toHaveLength(1);
  });

  it("refuses a note that is empty or over 5,000 characters", async () => {
    const scope = await tenant();
    const owner = { householdId: await family(scope) };
    const { noteId } = await write(scope, owner, "a".repeat(5_000));
    for (const body of ["  ", "a".repeat(5_001)]) {
      expect(await codeOf(write(scope, owner, body))).toBe("invalid_input");
      expect(await codeOf(edit(scope, owner, noteId, 1, WRITER, body))).toBe("invalid_input");
    }
  });

  it("holds 500 notes and refuses the 501st, also when two are written at once", async () => {
    const scope = await tenant();
    const householdId = await family(scope);
    const owner = { householdId };
    await fill(scope, householdId, 499);
    // The second writer starts while the first holds the family and has not committed.
    let second: Promise<string> | undefined;
    await inScope(scope, async (tx) => {
      await createPastoralNote(tx, kms, KEY_ARN, {
        ...owner,
        body: "The 500th.",
        actorUserId: WRITER,
        now: NOW,
      });
      second = codeOf(write(scope, owner));
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(await second).toBe("too_many");
    expect(await codeOf(write(scope, owner))).toBe("too_many");
    // Another family's count is its own.
    expect(await codeOf(write(scope, { householdId: await family(scope) }))).toBe("ok");
  });

  it("pages 50 at a time without a gap or a repeat, also at equal times", async () => {
    const scope = await tenant();
    const owner = { personId: await person(scope) };
    const written: string[] = [];
    for (let i = 0; i < 53; i += 1) {
      written.push((await write(scope, owner)).noteId);
    }
    // One newer note, and one that differs from the rest by a microsecond.
    const newest = (await write(scope, owner, "Newest.", LATER)).noteId;
    await migrator`
      update app.pastoral_notes set created_at = created_at + interval '1 microsecond'
      where id = ${written[0]!}::uuid
    `;
    const expected = [newest, written[0]!, ...written.slice(1).sort().reverse()];

    const first = await read(scope, owner);
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).not.toBeNull();
    const second = await read(scope, owner, first.nextCursor!);
    expect(second.items).toHaveLength(4);
    expect(second.nextCursor).toBeNull();
    expect([...first.items, ...second.items].map((n) => n.noteId)).toEqual(expected);

    for (const cursor of ["x", `.${first.nextCursor}`, "e30", ""]) {
      expect(await codeOf(read(scope, owner, cursor)), cursor).toBe("invalid_input");
    }
  });

  it("answers a child's, an unknown and another community's id the same way", async () => {
    const scope = await tenant();
    const sibling = await tenant(scope.orgId);
    const householdId = await family(scope);
    const child = await person(scope, { householdId, declaredAdult: false });
    for (const [where, owner] of [
      [scope, { personId: child }],
      [scope, { personId: newId() }],
      [scope, { householdId: newId() }],
      [sibling, { householdId }],
      [sibling, { personId: await person(scope) }],
    ] as [Scope, PastoralNoteOwner][]) {
      expect(await codeOf(read(where, owner))).toBe("not_found");
      expect(await codeOf(write(where, owner))).toBe("not_found");
      expect(await codeOf(edit(where, owner, newId(), 1))).toBe("not_found");
      expect(await codeOf(remove(where, owner, newId()))).toBe("not_found");
    }
  });

  it("names the community itself, on a connection that row security does not bind", async () => {
    const scope = await tenant();
    const sibling = await tenant(scope.orgId);
    const owner = { householdId: await family(scope) };
    await write(scope, owner);
    const past = withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(migrator, sibling, (tx) =>
        listPastoralNotes(tx, kms, KEY_ARN, { ...owner, actorUserId: WRITER }),
      ),
    );
    expect(await codeOf(past)).toBe("not_found");
  });

  it("closes a hidden family's and a hidden contact's notes, and opens them again on restore", async () => {
    const scope = await tenant();
    const householdId = await family(scope);
    const personId = await person(scope);
    const onFamily = await write(scope, { householdId });
    const onAdult = await write(scope, { personId });
    await inScope(scope, (tx) =>
      hideHousehold(tx, { householdId, version: 1, actorUserId: WRITER }),
    );
    await inScope(scope, (tx) => hidePerson(tx, { personId, actorUserId: WRITER }));

    for (const [owner, noteId] of [
      [{ householdId }, onFamily.noteId],
      [{ personId }, onAdult.noteId],
    ] as [PastoralNoteOwner, string][]) {
      expect(await codeOf(read(scope, owner))).toBe("not_found");
      expect(await codeOf(write(scope, owner))).toBe("not_found");
      expect(await codeOf(edit(scope, owner, noteId, 1))).toBe("not_found");
      expect(await codeOf(remove(scope, owner, noteId))).toBe("not_found");
    }

    await inScope(scope, (tx) =>
      restoreHousehold(tx, { householdId, version: 2, actorUserId: WRITER }),
    );
    await inScope(scope, (tx) => restorePerson(tx, { personId, version: 2, actorUserId: WRITER }));
    expect((await read(scope, { householdId })).items).toHaveLength(1);
    expect((await read(scope, { personId })).items).toHaveLength(1);
  });

  it("keeps a contact's notes when they move to another family, and the family's with the family", async () => {
    const scope = await tenant();
    const from = await family(scope);
    const to = await family(scope);
    const personId = await person(scope, { householdId: from });
    await write(scope, { personId }, "Own.");
    await write(scope, { householdId: from }, "Family.");
    await inScope(scope, (tx) =>
      moveAdult(tx, { personId, householdId: to, version: 1, actorUserId: WRITER }),
    );
    expect((await read(scope, { personId })).items).toMatchObject([{ body: "Own." }]);
    expect((await read(scope, { householdId: from })).items).toMatchObject([{ body: "Family." }]);
    expect((await read(scope, { householdId: to })).items).toEqual([]);
  });

  it("records each opening and change with ids only", async () => {
    const scope = await tenant();
    const householdId = await family(scope);
    const owner = { householdId };
    const { noteId } = await write(scope, owner, MARKER);
    await read(scope, owner);
    await edit(scope, owner, noteId, 1, WRITER, `${MARKER} again`);
    await remove(scope, owner, noteId);
    // An opening of a page with nothing on it is recorded too.
    await read(scope, owner);

    const rows = await migrator<{ action: string; actor_id: string; target_ids: string[] }[]>`
      select action, actor_id::text as actor_id, target_ids
      from app.audit_events
      where org_id = ${scope.orgId}::uuid and action like 'people.pastoral_note.%'
      order by id
    `;
    expect(rows.map((r) => [r.action.split(".")[2], r.target_ids])).toEqual([
      ["created", [noteId, householdId]],
      ["listed", [householdId]],
      ["updated", [noteId, householdId]],
      ["deleted", [noteId, householdId]],
      ["listed", [householdId]],
    ]);
    expect(rows.every((r) => r.actor_id === WRITER)).toBe(true);

    const [leak] = await migrator<{ count: number }[]>`
      select count(*)::int as count from app.audit_events e
      where e.org_id = ${scope.orgId}::uuid and e::text like ${`%${MARKER}%`}
    `;
    expect(leak?.count).toBe(0);
  });
});
