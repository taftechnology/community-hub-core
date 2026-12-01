import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  withUnscopedAppTransaction,
} from "../src/index.js";
import { createPlaintextAppSql, createPlaintextDirectSql } from "../src/plaintext.js";
import { applyTestMigrations } from "./migrate-test.js";

type Runtime = {
  directUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

const DIR = path.dirname(fileURLToPath(import.meta.url));

/** Fresh session: 42704. Reused after set_config: ''::uuid -> 22P02. */
const ORG_ID_UNSET =
  /unrecognized configuration parameter "app\.org_id"|invalid input syntax for type uuid/i;

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(path.join(DIR, ".runtime.json"), "utf8")) as Runtime;
}

function pooledAppUrl(runtime: Runtime, alias: "hub" | "hub_reuse"): string {
  return `postgres://app:${encodeURIComponent(runtime.passwords.app)}@127.0.0.1:6432/${alias}`;
}

async function backendPid(sql: ReturnType<typeof createPlaintextAppSql>): Promise<number> {
  const rows = await sql<{ pid: number }[]>`select pg_backend_pid() as pid`;
  const pid = rows[0]?.pid;
  expect(pid).toEqual(expect.any(Number));
  return pid as number;
}

async function assertSameBackend(
  a: ReturnType<typeof createPlaintextAppSql>,
  b: ReturnType<typeof createPlaintextAppSql>,
): Promise<void> {
  const pidA = await backendPid(a);
  const pidB = await backendPid(b);
  expect(pidA, "PgBouncer alias must reuse one server backend").toBe(pidB);
}

describe.sequential("withUnscopedAppTransaction", () => {
  beforeAll(async () => {
    const runtime = loadRuntime();
    const migration = createPlaintextDirectSql(runtime.directUrl);
    try {
      await applyProductMigrations(migration);
    } finally {
      await migration.end({ timeout: 1 });
    }
    await applyTestMigrations({ mode: "test" }, runtime.directUrl);
  });

  // Spec test 24 / Pin 20
  it("sets app.org_id and app.community_id to empty string at the first statement inside the helper (L3)", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextAppSql(pooledAppUrl(runtime, "hub"));
    try {
      const settings = await withUnscopedAppTransaction(sql, async (tx) => {
        const [row] = await tx<{ org_id: string | null; community_id: string | null }[]>`
          select
            current_setting('app.org_id', true) as org_id,
            current_setting('app.community_id', true) as community_id
        `;
        return row;
      });

      expect(settings).toEqual({ org_id: "", community_id: "" });
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("pin 20: sets neither app.org_id nor app.community_id inside the transaction", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextAppSql(pooledAppUrl(runtime, "hub"));
    try {
      const result = await withUnscopedAppTransaction(sql, async (tx) => {
        const [settings] = await tx<{ org_id: string | null; community_id: string | null }[]>`
          select
            current_setting('app.org_id', true) as org_id,
            current_setting('app.community_id', true) as community_id
        `;
        const [xact] = await tx<{ txid: string }[]>`select pg_current_xact_id()::text as txid`;
        return { settings, txid: xact?.txid };
      });

      expect(result.settings?.org_id ?? "").toBe("");
      expect(result.settings?.community_id ?? "").toBe("");
      expect(result.txid).toBeTruthy();

      await expect(
        withUnscopedAppTransaction(sql, async (tx) => {
          await tx`select * from app.synthetic`;
        }),
      ).rejects.toThrow(ORG_ID_UNSET);
    } finally {
      await sql.end({ timeout: 1 });
    }
  });

  it("does not leak withAppTransaction scope into withUnscopedAppTransaction on hub_reuse", async () => {
    const runtime = loadRuntime();
    const url = pooledAppUrl(runtime, "hub_reuse");
    const a = createPlaintextAppSql(url);
    const b = createPlaintextAppSql(url);
    try {
      await assertSameBackend(a, b);
      await withAppTransaction(a, { orgId: newId(), communityId: newId() }, async (tx) => {
        await tx`select 1`;
      });

      const settings = await withUnscopedAppTransaction(b, async (tx) => {
        const [row] = await tx<{ org_id: string | null; community_id: string | null }[]>`
          select
            current_setting('app.org_id', true) as org_id,
            current_setting('app.community_id', true) as community_id
        `;
        return row;
      });
      expect(settings?.org_id ?? "").toBe("");
      expect(settings?.community_id ?? "").toBe("");

      await expect(
        withUnscopedAppTransaction(b, async (tx) => {
          await tx`select * from app.synthetic`;
        }),
      ).rejects.toThrow(ORG_ID_UNSET);
    } finally {
      await a.end({ timeout: 1 });
      await b.end({ timeout: 1 });
    }
  });
});
