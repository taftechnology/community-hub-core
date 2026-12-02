import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Sql } from "postgres";
import { applyProductMigrations } from "@community-hub/db";
import { createPlaintextDirectSql, createPlaintextIdentitySql } from "@community-hub/db/plaintext";
import { beforeAll, describe, expect, it } from "vitest";

import { lockSecondFactor, lockSecondFactorPair } from "./second-factor-lock.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { identity: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function identityUrl(runtime: Runtime): string {
  const password = encodeURIComponent(runtime.passwords.identity);
  return `postgres://identity:${password}@127.0.0.1:5432/hub_product_only`;
}

async function waitForSecondFactorLockWaiter(
  observer: Sql,
  userId: string,
  holderPid: number,
  isSettled: () => boolean,
): Promise<number | null> {
  const pollStart = Date.now();
  while (Date.now() - pollStart < 5_000) {
    if (isSettled()) {
      return null;
    }
    const waitingRows = await observer<{ pid: number }[]>`
      with lock_key as (
        select hashtextextended('2fa:' || ${userId}::uuid::text, 0) as key
      )
      select a.pid
      from pg_stat_activity a
      join pg_locks l on l.pid = a.pid
      cross join lock_key
      where a.wait_event_type = 'Lock'
        and a.wait_event = 'advisory'
        and l.locktype = 'advisory'
        and l.objsubid = 1
        and not l.granted
        and l.classid::bigint = ((lock_key.key >> 32) & 4294967295::bigint)
        and l.objid::bigint = (lock_key.key & 4294967295::bigint)
        and a.pid <> ${holderPid}
    `;
    if (waitingRows[0] !== undefined) {
      return waitingRows[0].pid;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  return null;
}

async function heldSecondFactorLocksForPid(
  observer: Sql,
  userId: string,
  pid: number,
): Promise<{ pid: number }[]> {
  return observer<{ pid: number }[]>`
    with lock_key as (
      select hashtextextended('2fa:' || ${userId}::uuid::text, 0) as key
    )
    select l.pid
    from pg_locks l
    cross join lock_key
    where l.locktype = 'advisory'
      and l.objsubid = 1
      and l.granted
      and l.classid::bigint = ((lock_key.key >> 32) & 4294967295::bigint)
      and l.objid::bigint = (lock_key.key & 4294967295::bigint)
      and l.pid = ${pid}
  `;
}

beforeAll(async () => {
  const runtime = loadRuntime();
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  try {
    await applyProductMigrations(direct);
  } finally {
    await direct.end({ timeout: 1 });
  }
});

describe("lockSecondFactorPair", () => {
  it("pin c1: lockSecondFactorPair takes the two 2fa locks in the same lower-cased order regardless of UUID case", async () => {
    const runtime = loadRuntime();
    const sql = createPlaintextIdentitySql(identityUrl(runtime));
    const holder = createPlaintextDirectSql(runtime.productOnlyUrl);
    const observer = createPlaintextDirectSql(runtime.productOnlyUrl);

    // Canonical lower-case order puts 'aaaaaaaa-...' before 'bbbbbbbb-...'.
    // Without lower-casing first, UTF-16 comparison puts 'BBBBBBBB-...' before 'aaaaaaaa-...'.
    const lowLower = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const highLower = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const highUpper = highLower.toUpperCase();
    const lowUpper = lowLower.toUpperCase();

    try {
      for (const [firstId, secondId] of [
        [highUpper, lowLower],
        [lowUpper, highLower],
      ] as const) {
        let releaseLock: () => void = () => undefined;
        const holdLock = new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
        let notifyLocked: () => void = () => undefined;
        const locked = new Promise<void>((resolve) => {
          notifyLocked = resolve;
        });
        let holderPid = 0;

        const holderPromise = holder.begin(async (tx) => {
          const pidRows = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
          holderPid = pidRows[0]!.pid;
          await lockSecondFactor(tx, lowLower);
          notifyLocked();
          await holdLock;
        });

        let settled = false;
        let pairPromise: Promise<void> | undefined;
        try {
          await Promise.race([locked, holderPromise]);
          pairPromise = sql
            .begin(async (tx) => {
              await lockSecondFactorPair(tx, firstId, secondId);
            })
            .finally(() => {
              settled = true;
            });

          const waiterPid = await waitForSecondFactorLockWaiter(
            observer,
            lowLower,
            holderPid,
            () => settled,
          );
          expect(waiterPid).not.toBeNull();
          expect(settled).toBe(false);

          const heldOnHigh = await heldSecondFactorLocksForPid(observer, highLower, waiterPid ?? 0);
          expect(heldOnHigh).toHaveLength(0);

          releaseLock();
          await holderPromise;
          await expect(pairPromise).resolves.toBeUndefined();
        } finally {
          releaseLock();
          await Promise.allSettled([pairPromise, holderPromise]);
        }
      }

      // Same UUID in opposite cases hashes the same key and takes one lock cleanly.
      let releaseSameLock: () => void = () => undefined;
      const holdSameLock = new Promise<void>((resolve) => {
        releaseSameLock = resolve;
      });
      let notifySameLocked: () => void = () => undefined;
      const sameLocked = new Promise<void>((resolve) => {
        notifySameLocked = resolve;
      });
      let sameHolderPid = 0;

      const sameHolderPromise = holder.begin(async (tx) => {
        const pidRows = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        sameHolderPid = pidRows[0]!.pid;
        await lockSecondFactor(tx, lowLower);
        notifySameLocked();
        await holdSameLock;
      });

      let sameSettled = false;
      let samePairPromise: Promise<void> | undefined;
      try {
        await Promise.race([sameLocked, sameHolderPromise]);
        samePairPromise = sql
          .begin(async (tx) => {
            await lockSecondFactorPair(tx, lowUpper, lowLower);
          })
          .finally(() => {
            sameSettled = true;
          });

        const waiterPid = await waitForSecondFactorLockWaiter(
          observer,
          lowLower,
          sameHolderPid,
          () => sameSettled,
        );
        expect(waiterPid).not.toBeNull();
        expect(sameSettled).toBe(false);

        releaseSameLock();
        await sameHolderPromise;
        await expect(samePairPromise).resolves.toBeUndefined();
      } finally {
        releaseSameLock();
        await Promise.allSettled([samePairPromise, sameHolderPromise]);
      }
    } finally {
      await sql.end({ timeout: 1 });
      await holder.end({ timeout: 1 });
      await observer.end({ timeout: 1 });
    }
  }, 20_000);
});
