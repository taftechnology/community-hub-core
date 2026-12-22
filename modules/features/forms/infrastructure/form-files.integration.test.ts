import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { applyProductMigrations, withAppTransaction, type AppTransaction } from "@community-hub/db";

import {
  adultInput,
  connect,
  createFakeSealer,
  fixedRandom,
  makeCommunity,
  makeScope,
  manualClock,
  publishedForm,
  submit,
  type AppSql,
  type Direct,
  type Scope,
} from "../test/fixtures/support.js";
import { createFormsRepository } from "./forms.js";
import {
  FORM_TOKEN_LIFE_MS,
  LIVE_UNCLAIMED_COUNT,
  RELEASE_SELECT,
  createFormFiles,
  type FormFiles,
} from "./form-files.js";
import type { FormFilesPort } from "./ports.js";
import { createSubmissionsRepository } from "./submissions.js";

const NOW = new Date("2026-12-15T09:00:00Z");
const HOUR = 60 * 60 * 1000;
const ACTOR = randomUUID();

type Call =
  | { op: "discard"; scope: Scope; fileId: string; inTransaction: boolean }
  | { op: "sweepStale"; scope: Scope; limit: number; now: Date }
  | { op: "purgeDiscarded"; scope: Scope; fileIds: readonly string[] };

/**
 * A FormFilesPort that records its calls and writes nothing. `discard` proves it was handed a live
 * transaction by querying it. The end-to-end files behaviour is in apps/api, not here.
 */
class FakeFormFilesPort implements FormFilesPort {
  readonly calls: Call[] = [];

  async discard(tx: AppTransaction, scope: Scope, fileId: string): Promise<void> {
    const probe = await tx<{ one: number }[]>`select 1 as one`;
    this.calls.push({ op: "discard", scope, fileId, inTransaction: probe[0]?.one === 1 });
  }

  async prepareAttach(
    _scope: Scope,
    fileId: string,
  ): Promise<{ fileId: string; contentType: string; sizeBytes: number }> {
    return { fileId, contentType: "application/pdf", sizeBytes: 1 };
  }

  async deleteUploadSource(): Promise<{ ok: true }> {
    return { ok: true };
  }

  async sweepStale(scope: Scope, options: { limit: number; now: Date }): Promise<number> {
    this.calls.push({ op: "sweepStale", scope, limit: options.limit, now: options.now });
    return 0;
  }

  async purgeDiscarded(scope: Scope, fileIds: readonly string[]): Promise<number> {
    this.calls.push({ op: "purgeDiscarded", scope, fileIds });
    return 0;
  }

  discarded(): string[] {
    return this.calls.flatMap((c) => (c.op === "discard" ? [c.fileId] : []));
  }

  reset(): void {
    this.calls.length = 0;
  }
}

let direct: Direct;
let app: AppSql;
const clock = manualClock(NOW);
const sealer = createFakeSealer();
const adultRandom = fixedRandom([1, 2, 3, 4, 5, 6]);
const port = new FakeFormFilesPort();

const forms = () => createFormsRepository({ sql: app, clock });
const subsFor = () => createSubmissionsRepository({ sql: app, clock, random: adultRandom });

beforeAll(async () => {
  const connection = connect();
  direct = connection.direct;
  app = connection.app;
  await applyProductMigrations(direct);
});

afterAll(async () => {
  await app.end({ timeout: 1 });
  await direct.end({ timeout: 1 });
});

/** The release and the count, built over the real app connection with the fake port. */
function filesFor(): FormFiles {
  return createFormFiles({ sql: app, port, clock });
}

type Base = { scope: Scope; formId: string; versionId: string; adultId: string };

/** A new organisation with one community, a published form and one adult submission. */
async function fresh(): Promise<Base> {
  return formIn(await makeScope(direct));
}

/** A second community of an organisation, with its own form and submission (a link needs a form in its own community). */
async function sisterCommunity(orgId: string): Promise<Base> {
  return formIn(await makeCommunity(direct, orgId));
}

async function formIn(scope: Scope): Promise<Base> {
  const form = await publishedForm(forms(), scope, "Contact", ACTOR);
  const adult = await submit(app, sealer, subsFor(), scope, adultInput(form, randomUUID()));
  return { scope, formId: form.formId, versionId: form.versionId, adultId: adult.id };
}

async function seedFile(scope: Scope, status: string): Promise<string> {
  const fileId = randomUUID();
  await withAppTransaction(app, scope, async (tx) => {
    await tx`
      insert into app.files (org_id, community_id, id, purpose, content_type, size_bytes, status, object_key, created_by, created_at, updated_at)
      values (${scope.orgId}, ${scope.communityId}, ${fileId}, 'form_attachment', 'application/pdf', 10, ${status}, ${`k-${fileId}`}, null, ${NOW}, ${NOW})
    `;
  });
  return fileId;
}

type LinkSeed = {
  readonly claimedAt: Date | null;
  readonly submissionId: string | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
};

async function seedLink(base: Base, fileStatus: string, link: LinkSeed): Promise<string> {
  const fileId = await seedFile(base.scope, fileStatus);
  await withAppTransaction(app, base.scope, async (tx) => {
    await tx`
      insert into app.form_submission_files
        (org_id, community_id, id, form_id, version_id, field_key, file_id, submission_id, created_at, expires_at, claimed_at)
      values
        (${base.scope.orgId}, ${base.scope.communityId}, ${randomUUID()}, ${base.formId}, ${base.versionId}, ${randomUUID()},
         ${fileId}, ${link.submissionId}, ${link.createdAt}, ${link.expiresAt}, ${link.claimedAt})
    `;
  });
  return fileId;
}

/** Four kinds of row: two that the release takes, two it must leave alone. */
async function seedMixed(base: Base): Promise<{
  expired: string;
  released: string;
  live: string;
  submitted: string;
}> {
  return {
    expired: await seedLink(base, "checked", {
      claimedAt: null,
      submissionId: null,
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
      expiresAt: new Date(NOW.getTime() - HOUR),
    }),
    released: await seedLink(base, "ready", {
      claimedAt: new Date(NOW.getTime() - 30 * 60 * 1000),
      submissionId: null,
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
      expiresAt: new Date(NOW.getTime() + HOUR),
    }),
    live: await seedLink(base, "pending", {
      claimedAt: null,
      submissionId: null,
      createdAt: NOW,
      expiresAt: new Date(NOW.getTime() + HOUR),
    }),
    submitted: await seedLink(base, "ready", {
      claimedAt: new Date(NOW.getTime() - HOUR),
      submissionId: base.adultId,
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
      expiresAt: new Date(NOW.getTime() - HOUR),
    }),
  };
}

describe("forms file port: release, token and cap, through a fake port", () => {
  it("FU-74 releases released rows and expired unclaimed tokens inside a transaction, then sweeps with the same limit and now", async () => {
    const base = await fresh();
    const seeded = await seedMixed(base);
    port.reset();

    const released = await filesFor().releaseFiles(base.scope, { limit: 50 });

    expect(released).toBe(2);
    const discards = port.calls.filter((c) => c.op === "discard");
    expect(discards.map((c) => (c.op === "discard" ? c.fileId : "")).sort()).toEqual(
      [seeded.expired, seeded.released].sort(),
    );
    for (const call of discards) {
      expect(call.op === "discard" && call.inTransaction).toBe(true);
    }
    const sweeps = port.calls.filter((c) => c.op === "sweepStale");
    expect(sweeps).toEqual([{ op: "sweepStale", scope: base.scope, limit: 50, now: NOW }]);
    expect(port.calls.at(-1)?.op).toBe("sweepStale");
    expect(port.discarded()).not.toContain(seeded.live);
    expect(port.discarded()).not.toContain(seeded.submitted);
  });

  it("FU-74 a token expiring exactly now is released", async () => {
    const base = await fresh();
    const atNow = await seedLink(base, "checked", {
      claimedAt: null,
      submissionId: null,
      createdAt: new Date(NOW.getTime() - HOUR),
      expiresAt: NOW,
    });
    port.reset();

    const released = await filesFor().releaseFiles(base.scope, { limit: 50 });

    expect(released).toBe(1);
    expect(port.discarded()).toEqual([atNow]);
  });

  it("FU-74 at most limit files are released per call, and the sweep gets the same limit", async () => {
    const base = await fresh();
    for (let i = 0; i < 3; i += 1) {
      await seedLink(base, "ready", {
        claimedAt: new Date(NOW.getTime() - HOUR),
        submissionId: null,
        createdAt: NOW,
        expiresAt: new Date(NOW.getTime() + HOUR),
      });
    }
    port.reset();

    const released = await filesFor().releaseFiles(base.scope, { limit: 2 });

    expect(released).toBe(2);
    expect(port.discarded()).toHaveLength(2);
    expect(port.calls.filter((c) => c.op === "sweepStale")).toEqual([
      { op: "sweepStale", scope: base.scope, limit: 2, now: NOW },
    ]);
  });

  it("FU-74 the release is scoped to one organisation and one community, by statement and by rows", async () => {
    // The statement names both predicates, in this order.
    expect(RELEASE_SELECT).toMatch(/org_id = \$1::uuid/);
    expect(RELEASE_SELECT).toMatch(/community_id = \$2::uuid/);
    expect(RELEASE_SELECT).toMatch(/limit \$4/);

    const mine = await fresh();
    const sameOrg = await sisterCommunity(mine.scope.orgId);
    const otherOrg = await fresh();
    const expired = {
      claimedAt: null,
      submissionId: null,
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
      expiresAt: new Date(NOW.getTime() - HOUR),
    };
    const mineFile = await seedLink(mine, "checked", expired);
    const otherCommunityFile = await seedLink(sameOrg, "checked", expired);
    const otherOrgFile = await seedLink(otherOrg, "checked", expired);
    port.reset();

    await filesFor().releaseFiles(mine.scope, { limit: 50 });

    expect(port.discarded()).toEqual([mineFile]);
    expect(port.discarded()).not.toContain(otherCommunityFile);
    expect(port.discarded()).not.toContain(otherOrgFile);
    expect(port.calls.filter((c) => c.op === "sweepStale")).toEqual([
      { op: "sweepStale", scope: mine.scope, limit: 50, now: NOW },
    ]);
  });

  it("FU-74 the release select skips locked rows, and the call does not wait for them", async () => {
    const base = await fresh();
    const expired = {
      claimedAt: null,
      submissionId: null,
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
      expiresAt: new Date(NOW.getTime() - HOUR),
    };
    // The locked row is the older one, so the release's order would reach it first.
    const locked = await seedLink(base, "checked", expired);
    const free = await seedLink(base, "checked", {
      ...expired,
      createdAt: new Date(NOW.getTime() - HOUR),
    });
    let lockHeld: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      lockHeld = resolve;
    });
    let letGo: () => void = () => undefined;
    const release = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    // A second connection holds the locked row's lock until the test lets go.
    const holder = withAppTransaction(app, base.scope, async (tx) => {
      await tx`select file_id from app.form_submission_files where file_id = ${locked} for update`;
      lockHeld();
      await release;
    });
    await Promise.race([held, holder]);
    port.reset();

    const outcome = filesFor().releaseFiles(base.scope, { limit: 50 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), 2_000);
    });
    const first = await Promise.race([outcome.then(() => "done" as const), timedOut]);
    clearTimeout(timer);
    letGo();
    await holder;
    const released = await outcome;

    expect(first).toBe("done");
    expect(released).toBe(1);
    expect(port.discarded()).toEqual([free]);
    expect(port.discarded()).not.toContain(locked);
  });

  it("FU-74 the release and cap statements filter by organisation and community themselves, through the privileged connection", async () => {
    const mine = await fresh();
    const sameOrg = await sisterCommunity(mine.scope.orgId);
    const otherOrg = await fresh();
    const expired = {
      claimedAt: null,
      submissionId: null,
      createdAt: new Date(NOW.getTime() - 2 * HOUR),
      expiresAt: new Date(NOW.getTime() - HOUR),
    };
    const live = {
      claimedAt: null,
      submissionId: null,
      createdAt: NOW,
      expiresAt: new Date(NOW.getTime() + HOUR),
    };
    const mineFile = await seedLink(mine, "checked", expired);
    await seedLink(sameOrg, "checked", expired);
    await seedLink(otherOrg, "checked", expired);
    await seedLink(mine, "pending", live);
    await seedLink(sameOrg, "pending", live);
    await seedLink(otherOrg, "pending", live);

    // The privileged connection bypasses row security, so only the statements' own predicates scope it.
    const released = await direct.unsafe<{ file_id: string }[]>(RELEASE_SELECT, [
      mine.scope.orgId,
      mine.scope.communityId,
      NOW.toISOString(),
      50,
    ]);
    expect.soft(released.map((row) => row.file_id)).toEqual([mineFile]);

    const counted = await direct.unsafe<{ n: number }[]>(LIVE_UNCLAIMED_COUNT, [
      mine.scope.orgId,
      mine.scope.communityId,
      NOW.toISOString(),
    ]);
    expect.soft(counted[0]?.n).toBe(1);
  });

  it("FU-74 the live unclaimed count leaves out expired rows, claimed rows and other communities", async () => {
    const base = await fresh();
    const other = await sisterCommunity(base.scope.orgId);
    const live = {
      claimedAt: null,
      submissionId: null,
      createdAt: NOW,
      expiresAt: new Date(NOW.getTime() + HOUR),
    };
    await seedLink(base, "pending", live);
    await seedLink(base, "pending", {
      ...live,
      expiresAt: new Date(NOW.getTime() - 1),
    });
    await seedLink(base, "ready", { ...live, claimedAt: NOW, submissionId: null });
    await seedLink(other, "pending", live);

    expect(await filesFor().countLiveUnclaimed(base.scope)).toBe(1);
    expect(await filesFor().countLiveUnclaimed(other.scope)).toBe(1);
    expect(LIVE_UNCLAIMED_COUNT).toMatch(/expires_at > \$3/);
  });

  it("FU-74 a token is issued for one hour from the clock, reads back in its own scope only", async () => {
    const base = await fresh();
    const other = await fresh();
    const fileId = await seedFile(base.scope, "pending");
    const token = await filesFor().insertToken(base.scope, {
      formId: base.formId,
      versionId: base.versionId,
      fieldKey: randomUUID(),
      fileId,
    });

    expect(token.createdAt).toEqual(NOW);
    expect(token.expiresAt.getTime() - token.createdAt.getTime()).toBe(FORM_TOKEN_LIFE_MS);
    expect(token.claimedAt).toBeNull();
    expect(token.submissionId).toBeNull();
    expect(await filesFor().readToken(base.scope, token.id)).toEqual(token);
    expect(await filesFor().readToken(other.scope, token.id)).toBeNull();
  });
});
