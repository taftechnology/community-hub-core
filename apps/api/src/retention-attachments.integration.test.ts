import { addMember } from "@community-hub/access/testing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { fileKey, uploadKey } from "@community-hub/files";
import {
  CLAIM_SQL,
  createFormsRepository,
  createSubmissionsRepository,
} from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import { createPerson, hidePerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createFormFilesFor } from "./forms-files-port.js";
import { runRetention, type RetentionDeps } from "./retention-timer.js";
import {
  createEnquiriesHarness,
  type EnquiriesHarness,
  type EnquiriesLib,
  type Session,
} from "./test-support/enquiries-harness.js";
import {
  arn,
  CLOCK,
  pdfBytes,
  type FileForm,
  type World,
} from "./test-support/forms-public-harness.js";

// Unused by the other integration files: each file owns its port.
const PORT = 18752;
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
// Later than the clock: a released token must be refused by its claimed_at, not by an expired expires_at.
const LATER = new Date(CLOCK.getTime() + 86_400_000);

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

/** Thrown inside a probe transaction so its writes roll back. */
const ROLLBACK = new Error("probe rollback");

type Purged = {
  personId: string;
  submissionIds: string[];
  /** One entry per submission's file: the file id and its link row (token) id. */
  files: { fileId: string; tokenId: string }[];
};

describe(
  "the retention pass releases the attachments of a purged contact's submissions",
  { timeout: 900_000 },
  () => {
    let t: EnquiriesHarness;
    let w: World;
    let owner: Session;
    let form: FileForm;
    const logs: { message: string; fields?: unknown }[] = [];

    beforeAll(async () => {
      t = await createEnquiriesHarness(PORT, lib);
      await t.start();
      w = await t.h.newWorld("cs");
      owner = await t.owner(w.scope);
      form = await t.h.addFileForm(w.scope, "Purge form");
    }, 300_000);

    afterAll(async () => {
      await t?.stop();
    });

    const keysOf = (scope: World["scope"], fileId: string) => [
      uploadKey(scope, fileId),
      fileKey(scope, fileId),
    ];
    const liveKeys = (scope: World["scope"], fileIds: readonly string[]) =>
      fileIds.flatMap((id) => keysOf(scope, id)).filter((key) => t.h.store.objects.has(key));

    async function countWhere(
      sqlText: "files" | "links",
      fileIds: readonly string[],
    ): Promise<number> {
      if (fileIds.length === 0) {
        return 0;
      }
      const rows =
        sqlText === "files"
          ? await t.direct<{ n: string }[]>`
            select count(*)::text as n from app.files where id = any(${[...fileIds]}::uuid[])`
          : await t.direct<{ n: string }[]>`
            select count(*)::text as n from app.form_submission_files
            where file_id = any(${[...fileIds]}::uuid[])`;
      return Number(rows[0]?.n ?? 0);
    }

    /**
     * One adult with `count` submissions of `scope`'s form, each with one claimed file. The files'
     * objects are written to the store, as the save would have left them.
     */
    async function adultWithFiles(
      scope: World["scope"],
      formOf: FileForm,
      count: number,
      label: string,
      actor: Session,
    ): Promise<Purged> {
      const personId = await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(t.app as never, scope, async (tx) => {
          const created = await createPerson(tx, t.kms, arn(), {
            now: CLOCK,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: label,
            familyName: "Example",
            email: null,
            phone: null,
            actorUserId: actor.userId,
          });
          return created.personId;
        }),
      );
      const repo = createSubmissionsRepository({
        sql: t.app as never,
        clock: { now: () => CLOCK },
      });
      const purged: Purged = { personId, submissionIds: [], files: [] };
      for (let index = 0; index < count; index += 1) {
        const submission = await t.seed({ ...w, scope, formId: formOf.formId } as World, {
          answers: { [w.keys.name]: { first: label, last: String(index) } },
        });
        expect(await repo.linkContact(scope, submission.id, personId)).toBe(true);
        const fileId = newId();
        const tokenId = newId();
        await withAppTransaction(t.app as never, scope, async (tx) => {
          await tx`
          insert into app.files (
            org_id, community_id, id, purpose, content_type, size_bytes, status, object_key,
            created_by, created_at, updated_at
          ) values (
            ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${fileId}::uuid, 'form_attachment',
            'application/pdf', 2048, 'ready', ${fileKey(scope, fileId)}, null, ${CLOCK}, ${CLOCK}
          )
        `;
          await tx`
          insert into app.form_submission_files (
            org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id,
            created_at, expires_at, claimed_at
          ) values (
            ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${tokenId}::uuid,
            ${formOf.formId}::uuid, ${formOf.versionId}::uuid, ${formOf.fileKey}::uuid,
            ${fileId}::uuid, ${submission.id}::uuid, ${CLOCK}, ${LATER}, ${CLOCK}
          )
        `;
        });
        // Both keys, as a source left behind by a failed best-effort delete (A20) would leave them.
        t.h.store.put(fileKey(scope, fileId), pdfBytes());
        t.h.store.put(uploadKey(scope, fileId), pdfBytes());
        purged.submissionIds.push(submission.id);
        purged.files.push({ fileId, tokenId });
      }
      return purged;
    }

    /** Hides the contact, then ages the hiding past 720 hours with the trigger off (a short owner transaction). */
    async function hideAndAge(
      scope: World["scope"],
      personId: string,
      actor: Session,
    ): Promise<void> {
      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(t.app as never, scope, (tx) =>
          hidePerson(tx, { personId, actorUserId: actor.userId }),
        ),
      );
      await withAppTransaction(t.direct as never, scope, async (tx) => {
        await tx.unsafe("ALTER TABLE app.persons DISABLE TRIGGER USER");
        await tx`
        update app.persons
        set deleted_at = now() - interval '721 hours', deleted_by = ${actor.userId}::uuid
        where id = ${personId}::uuid
      `;
        await tx.unsafe("ALTER TABLE app.persons ENABLE TRIGGER USER");
      });
    }

    /** The pass's dependencies, as apps/api/src/index.ts builds them. */
    function sweepDeps(overrides: Partial<RetentionDeps> = {}): RetentionDeps {
      return {
        checkout: ((role: string, run: (sql: never) => Promise<unknown>) =>
          run(
            (role === "identity" ? t.identity : t.app) as never,
          )) as unknown as RetentionDeps["checkout"],
        now: () => CLOCK,
        log: (message, fields) => {
          logs.push({ message, fields });
        },
        files: (sql) => t.h.deps.files!(sql as never),
        releaseFiles: (sql) =>
          createFormFilesFor(sql as never, t.h.deps.files!(sql as never), { now: () => CLOCK }),
        ...overrides,
      };
    }

    const runSweep = (deps: RetentionDeps) => runRetention(deps);

    it("FU-72 after the pass, neither key of a purged contact's file remains, and the file and link rows are gone", async () => {
      const gone = await adultWithFiles(w.scope, form, 2, "Gone", owner);
      await hideAndAge(w.scope, gone.personId, owner);
      expect(
        liveKeys(
          w.scope,
          gone.files.map((f) => f.fileId),
        ),
      ).toHaveLength(4);
      logs.length = 0;
      await runSweep(sweepDeps());
      expect(logs.filter((line) => line.message.includes("failed"))).toEqual([]);
      expect(
        liveKeys(
          w.scope,
          gone.files.map((f) => f.fileId),
        ),
      ).toEqual([]);
      expect(
        await countWhere(
          "files",
          gone.files.map((f) => f.fileId),
        ),
      ).toBe(0);
      expect(
        await countWhere(
          "links",
          gone.files.map((f) => f.fileId),
        ),
      ).toBe(0);
    });

    it("FU-72 a live contact's file is left alone while a purged contact's goes", async () => {
      const live = await adultWithFiles(w.scope, form, 1, "Live", owner);
      const gone = await adultWithFiles(w.scope, form, 1, "Counted", owner);
      await hideAndAge(w.scope, gone.personId, owner);
      await runSweep(sweepDeps());
      expect(
        liveKeys(
          w.scope,
          gone.files.map((f) => f.fileId),
        ),
      ).toEqual([]);
      expect(
        liveKeys(
          w.scope,
          live.files.map((f) => f.fileId),
        ),
      ).toHaveLength(2);
    });

    it("removes a purged contact's enquiry and attachment from a deleted form, and nothing else of it (ADR 0056)", async () => {
      const deleted = await t.h.addFileForm(w.scope, "Deleted before the purge");
      const live = await adultWithFiles(w.scope, deleted, 1, "Stays", owner);
      const gone = await adultWithFiles(w.scope, deleted, 1, "Erased", owner);
      await withRequest({ requestId: REQUEST_ID }, () =>
        createFormsRepository({ sql: t.app as never, clock: t.h.clock }).deleteForm(w.scope, {
          formId: deleted.formId,
          actorUserId: owner.userId,
        }),
      );
      await hideAndAge(w.scope, gone.personId, owner);
      logs.length = 0;
      await runSweep(sweepDeps());
      expect(logs.filter((line) => line.message.includes("failed"))).toEqual([]);
      const erased = gone.files.map((f) => f.fileId);
      const kept = live.files.map((f) => f.fileId);
      expect(liveKeys(w.scope, erased)).toEqual([]);
      expect(await countWhere("files", erased)).toBe(0);
      expect(liveKeys(w.scope, kept)).toHaveLength(2);
      expect(await countWhere("links", kept)).toBe(1);
      const left = await t.direct<{ id: string }[]>`
        select id::text as id from app.form_submissions where form_id = ${deleted.formId}::uuid
      `;
      expect(left.map((row) => row.id)).toEqual(live.submissionIds);
    });

    it("FU-72 the release is not gated on module.forms: a community without the entitlement releases its purged files", async () => {
      const plain = await t.h.newWorld("nf", { entitled: false });
      const plainOwner = await t.owner(plain.scope);
      const plainForm = await t.h.addFileForm(plain.scope, "Unentitled purge form");
      const gone = await adultWithFiles(plain.scope, plainForm, 1, "Unentitled", plainOwner);
      await hideAndAge(plain.scope, gone.personId, plainOwner);
      const ids = gone.files.map((f) => f.fileId);
      expect(liveKeys(plain.scope, ids)).toHaveLength(2);
      await runSweep(sweepDeps());
      expect(liveKeys(plain.scope, ids)).toEqual([]);
      expect(await countWhere("files", ids)).toBe(0);
    });

    it("FU-72 55 files of one contact go in one pass, at most 50 in a call", async () => {
      const bulk = await adultWithFiles(w.scope, form, 55, "Bulk", owner);
      await hideAndAge(w.scope, bulk.personId, owner);
      const fileIds = bulk.files.map((f) => f.fileId);
      expect(liveKeys(w.scope, fileIds)).toHaveLength(110);

      const limits: number[] = [];
      await runSweep(
        sweepDeps({
          releaseFiles: (sql) => {
            const real = createFormFilesFor(sql as never, t.h.deps.files!(sql as never), {
              now: () => CLOCK,
            });
            return {
              releaseFiles: (scope, options) => {
                if (scope.communityId === w.scope.communityId) {
                  limits.push(options.limit);
                }
                return real.releaseFiles(scope, options);
              },
            };
          },
        }),
      );
      expect(limits).toEqual([50, 50]);
      expect(liveKeys(w.scope, fileIds)).toEqual([]);
      expect(await countWhere("files", fileIds)).toBe(0);
    });

    it("FU-75 a released token is refused at step 11 after a real contact purge, while its file row is still ready; the file is removed after", async () => {
      const released = await adultWithFiles(w.scope, form, 1, "Released", owner);
      await hideAndAge(w.scope, released.personId, owner);
      const [only] = released.files;
      const fresh = await t.seed({ ...w, formId: form.formId } as World, {
        answers: { [w.keys.name]: { first: "Fresh", last: "Claim" } },
      });
      const probe = { claimed: "not probed" as string | null, status: "", linkClaimed: false };
      const deps = sweepDeps({
        releaseFiles: (sql) => {
          const real = createFormFilesFor(sql as never, t.h.deps.files!(sql as never), {
            now: () => CLOCK,
          });
          return {
            releaseFiles: async (scope, options) => {
              if (scope.communityId !== w.scope.communityId) {
                return real.releaseFiles(scope, options);
              }
              // The purge has committed: the link is released and the file row is still ready.
              await withAppTransaction(t.app as never, scope, async (tx) => {
                const rows = await tx<{ status: string }[]>`
                select f.status from app.files f where f.id = ${only!.fileId}::uuid`;
                probe.status = rows[0]?.status ?? "";
                const claim = await tx.unsafe<{ file_id: string }[]>(CLAIM_SQL, [
                  fresh.id,
                  CLOCK,
                  only!.tokenId,
                  form.formId,
                  form.versionId,
                  form.fileKey,
                ]);
                probe.claimed = claim[0]?.file_id ?? null;
                throw ROLLBACK;
              }).catch((error: unknown) => {
                if (error !== ROLLBACK) {
                  throw error;
                }
              });
              return real.releaseFiles(scope, options);
            },
          };
        },
      });
      await runSweep(deps);
      expect(probe.status).toBe("ready");
      expect(probe.claimed).toBeNull();
      expect(liveKeys(w.scope, [only!.fileId])).toEqual([]);
      expect(await countWhere("files", [only!.fileId])).toBe(0);
    });

    it("FU-A26-M1 a failed release is logged by class only, and a later pass that purges nobody does it", async () => {
      const failure = Object.assign(new Error("store unavailable"), { name: "StoreError" });
      const gone = await adultWithFiles(w.scope, form, 1, "Release fails", owner);
      await hideAndAge(w.scope, gone.personId, owner);
      const ids = gone.files.map((f) => f.fileId);
      logs.length = 0;
      await runSweep(
        sweepDeps({
          releaseFiles: () => ({
            releaseFiles: async () => {
              throw failure;
            },
          }),
        }),
      );
      expect(logs.filter((line) => line.message.endsWith("_failed"))).toContainEqual({
        message: "retention_released_files_failed",
        fields: { errorClass: "StoreError" },
      });
      const people = await t.direct<{ n: string }[]>`
        select count(*)::text as n from app.persons where id = ${gone.personId}::uuid
      `;
      expect(Number(people[0]?.n ?? 0)).toBe(0);
      expect(liveKeys(w.scope, ids)).toHaveLength(2);

      await runSweep(sweepDeps());
      expect(liveKeys(w.scope, ids)).toEqual([]);
      expect(await countWhere("files", ids)).toBe(0);
    });
  },
);
