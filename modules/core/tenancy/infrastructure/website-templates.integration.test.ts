import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TransactionSql } from "postgres";

import { applyProductMigrations, newId } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextPlatformSql } from "@community-hub/db/plaintext";

import {
  addWebsiteTemplate,
  claimWebsiteTemplate,
  deleteWebsiteTemplate,
  findWebsiteTemplate,
  listWebsiteTemplates,
  markWebsiteTemplateChecking,
  markWebsiteTemplateFailed,
  markWebsiteTemplateReady,
  readWebsiteTemplateCover,
  readWebsiteTemplateFile,
  saveWebsiteTemplatePiece,
  sweepWebsiteTemplates,
  updateWebsiteTemplate,
} from "../public/index.js";

type Runtime = { productOnlyUrl: string; passwords: { platform: string } };

const runtime = JSON.parse(
  readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../../packages/db/test/.runtime.json",
    ),
    "utf8",
  ),
) as Runtime;
const sql = createPlaintextPlatformSql(
  `postgres://platform:${encodeURIComponent(runtime.passwords.platform)}@127.0.0.1:5432/hub_product_only`,
);

beforeAll(async () => {
  const migration = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

afterAll(async () => {
  await sql.end({ timeout: 1 });
});

const SENTINEL = new Error("rollback");

// Each test runs in a transaction that is rolled back, so no row outlives it.
async function rolledBack(work: (tx: TransactionSql) => Promise<void>) {
  try {
    await sql.begin(async (tx) => {
      await work(tx);
      throw SENTINEL;
    });
  } catch (error) {
    if (error !== SENTINEL) throw error;
  }
}

const now = new Date("2026-12-31T01:00:00Z");
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
const PIECE = 4;
const FILE = Uint8Array.from([1, 2, 3, 4, 5, 6]);

async function start(tx: TransactionSql, cover: Uint8Array | null = null): Promise<string> {
  const id = newId();
  await addWebsiteTemplate(tx, {
    id,
    name: "Synthetic template",
    fileName: "synthetic.zip",
    sizeBytes: FILE.byteLength,
    cover,
    operatorEventId: newId(),
    now,
  });
  return id;
}

const piece = (tx: TransactionSql, id: string, position: number, bytes: Uint8Array) =>
  saveWebsiteTemplatePiece(tx, { id, position, bytes, pieceBytes: PIECE, now });

async function received(tx: TransactionSql): Promise<string> {
  const id = await start(tx);
  // Out of order, and one of them twice.
  expect(await piece(tx, id, 1, FILE.slice(4))).toBe("saved");
  expect(await piece(tx, id, 0, FILE.slice(0, 4))).toBe("saved");
  expect(await piece(tx, id, 0, FILE.slice(0, 4))).toBe("saved");
  return id;
}

const heldPieces = async (tx: TransactionSql, id: string) =>
  (await tx`select 1 from platform.website_template_pieces where template_id = ${id}`).length;

const one = async (tx: TransactionSql, id: string) =>
  (await listWebsiteTemplates(tx)).find((row) => row.id === id);

describe("the website template library", () => {
  it("puts the pieces together, keeps the cover, and drops the pieces once it is sent", async () => {
    await rolledBack(async (tx) => {
      const id = await received(tx);
      expect(await one(tx, id)).toBeUndefined();
      expect(await claimWebsiteTemplate(tx, { id, now })).toEqual({
        result: "claimed",
        name: "Synthetic template",
        sizeBytes: 6,
      });
      const file = await readWebsiteTemplateFile(tx, { id, sizeBytes: 6, pieceBytes: PIECE });
      expect(file).toEqual(FILE);

      await markWebsiteTemplateChecking(tx, { id, providerTemplateId: `p-${id}`, now });
      expect(await heldPieces(tx, id)).toBe(0);
      await markWebsiteTemplateReady(tx, { id, now });
      expect(await one(tx, id)).toEqual({
        id,
        name: "Synthetic template",
        fileName: "synthetic.zip",
        state: "ready",
        problem: null,
        detail: null,
        providerTemplateId: `p-${id}`,
        hasCover: false,
        createdAt: now,
        updatedAt: now,
      });

      const covered = await start(tx, Uint8Array.from([9, 8]));
      expect(Array.from((await readWebsiteTemplateCover(tx, covered)) ?? [])).toEqual([9, 8]);
      expect(await readWebsiteTemplateCover(tx, id)).toBeNull();
      expect(await readWebsiteTemplateCover(tx, "nonsense")).toBeNull();
    });
  });

  it("refuses a piece of the wrong size, or for an upload that isn't open", async () => {
    await rolledBack(async (tx) => {
      const id = await start(tx);
      expect(await piece(tx, id, 0, FILE.slice(0, 3))).toBe("wrong_size");
      expect(await piece(tx, id, 1, FILE.slice(0, 4))).toBe("wrong_size");
      expect(await piece(tx, id, 2, FILE.slice(0, 1))).toBe("wrong_size");
      expect(await piece(tx, newId(), 0, FILE.slice(0, 4))).toBe("not_found");
      expect(await claimWebsiteTemplate(tx, { id, now })).toEqual({ result: "incomplete" });
      expect(await claimWebsiteTemplate(tx, { id: newId(), now })).toEqual({ result: "not_found" });
    });
  });

  it("sends one template at a time, once", async () => {
    await rolledBack(async (tx) => {
      const first = await received(tx);
      const second = await received(tx);
      expect(await claimWebsiteTemplate(tx, { id: first, now })).toMatchObject({
        result: "claimed",
      });
      expect(await claimWebsiteTemplate(tx, { id: first, now })).toEqual({ result: "already" });
      expect(await claimWebsiteTemplate(tx, { id: second, now })).toEqual({ result: "busy" });
      expect(await piece(tx, first, 0, FILE.slice(0, 4))).toBe("not_found");

      await markWebsiteTemplateFailed(tx, {
        id: first,
        problem: "refused",
        detail: "x".repeat(900),
        now,
      });
      const failed = await one(tx, first);
      expect(failed).toMatchObject({ state: "failed", problem: "refused" });
      expect(failed?.detail).toHaveLength(500);
      expect(await heldPieces(tx, first)).toBe(0);
      expect(await claimWebsiteTemplate(tx, { id: second, now })).toMatchObject({
        result: "claimed",
      });
    });
  });

  it("clears an upload nobody finished, and fails one whose sending stopped", async () => {
    await rolledBack(async (tx) => {
      const open = await received(tx);
      const sending = await received(tx);
      await claimWebsiteTemplate(tx, { id: sending, now });

      await sweepWebsiteTemplates(tx, later(4));
      expect(await heldPieces(tx, open)).toBe(2);
      expect((await one(tx, sending))?.state).toBe("sending");

      await sweepWebsiteTemplates(tx, later(6));
      expect(await one(tx, sending)).toMatchObject({ state: "failed", problem: "interrupted" });
      expect(await heldPieces(tx, open)).toBe(2);

      await sweepWebsiteTemplates(tx, later(61));
      expect(await heldPieces(tx, open)).toBe(0);
      expect(await piece(tx, open, 0, FILE.slice(0, 4))).toBe("not_found");
    });
  });

  it("changes the name and the cover, keeps a cover it isn't given, and deletes one template", async () => {
    await rolledBack(async (tx) => {
      const other = await start(tx);
      const id = await start(tx, Uint8Array.from([9, 8]));
      expect(await findWebsiteTemplate(tx, id)).toBeNull();
      await tx`update platform.website_templates set state = 'ready', provider_template_id = ${id} where id = ${id}`;
      const cover = async () => Array.from((await readWebsiteTemplateCover(tx, id)) ?? []);

      await updateWebsiteTemplate(tx, { id, name: "Chapel", now: later(1) });
      expect(await one(tx, id)).toMatchObject({ name: "Chapel", updatedAt: later(1) });
      expect(await cover()).toEqual([9, 8]);
      await updateWebsiteTemplate(tx, { id, name: "Chapel", cover: Uint8Array.from([7]), now });
      expect(await cover()).toEqual([7]);
      await updateWebsiteTemplate(tx, { id, name: "Chapel", cover: null, now });
      expect(await cover()).toEqual([]);
      expect(await findWebsiteTemplate(tx, id)).toEqual({
        name: "Chapel",
        state: "ready",
        providerTemplateId: id,
      });

      await deleteWebsiteTemplate(tx, id);
      expect(await findWebsiteTemplate(tx, id)).toBeNull();
      expect(await piece(tx, other, 0, FILE.slice(0, 4))).toBe("saved");
    });
  });

  it("holds the rules in the database too", async () => {
    await rolledBack(async (tx) => {
      const id = await start(tx);
      for (const [change, rule] of [
        [`state = 'lost'`, "website_templates_state"],
        [`state = 'failed'`, "website_templates_problem_pair"],
        [`problem = 'refused'`, "website_templates_problem_pair"],
        [`state = 'failed', problem = 'other'`, "website_templates_problem"],
        [`detail = 'x'`, "website_templates_detail"],
        [`state = 'ready'`, "website_templates_provider_id_pair"],
        [`name = ''`, "website_templates_name_len"],
        [`size_bytes = 67108865`, "website_templates_size_bytes"],
        [`cover = decode(repeat('00', 524289), 'hex')`, "website_templates_cover_len"],
      ] as const) {
        const write = tx.savepoint((s) =>
          s.unsafe(`update platform.website_templates set ${change} where id = '${id}'`),
        );
        await expect(write, change).rejects.toMatchObject({ constraint_name: rule });
      }
    });
  });
});
