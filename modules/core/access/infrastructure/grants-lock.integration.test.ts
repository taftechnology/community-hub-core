import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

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
import { addMember, MemoryInvitationAddresses } from "@community-hub/access/testing";

import { bootstrapOwner, createCustomRole, grantRole, revokeRole } from "../public/index.js";
import { acceptInvitation, createInvitation } from "./invitations.js";
import { lockOrganisation } from "./membership.js";

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

const REQUEST_ID = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-11-29T00:00:00.000Z");

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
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

async function withParish(
  run: (env: {
    runtime: Runtime;
    app: ReturnType<typeof createPlaintextAppSql>;
    direct: ReturnType<typeof createPlaintextDirectSql>;
    scope: { orgId: string; communityId: string };
  }) => Promise<void>,
): Promise<void> {
  const runtime = loadRuntime();
  const platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
  const app = createPlaintextAppSql(roleUrl(runtime, "app"));
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const orgId = newId();
  const communityId = newId();
  const slug = `lock-${orgId.replaceAll("-", "")}`;

  try {
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}, ${slug}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}, ${orgId}, ${slug}, 'au')
      `;
    });
    await run({ runtime, app, direct, scope: { orgId, communityId } });
  } finally {
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  }
}

async function assertWaitsOnOrganisationLock<T>(
  runtime: Runtime,
  direct: ReturnType<typeof createPlaintextDirectSql>,
  scope: { orgId: string; communityId: string },
  writer: (tx: AppTransaction) => Promise<T>,
): Promise<T> {
  const holder = createPlaintextAppSql(roleUrl(runtime, "app"));
  const writerSql = createPlaintextAppSql(roleUrl(runtime, "app"));
  let lockHeld!: () => void;
  const isLockHeld = new Promise<void>((resolve) => {
    lockHeld = resolve;
  });
  let release!: () => void;
  const releaseGate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const holderPromise = withRequest({ requestId: REQUEST_ID }, () =>
    withAppTransaction(holder, scope, async (tx) => {
      await lockOrganisation(tx);
      lockHeld();
      await releaseGate;
    }),
  );
  holderPromise.catch(() => lockHeld());

  let writerPromise: Promise<T> = Promise.resolve(undefined as T);
  try {
    await isLockHeld;

    let writerPid: number | undefined;
    let settled = false;
    writerPromise = withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(writerSql, scope, async (tx) => {
        const pidRows = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        writerPid = pidRows[0]?.pid;
        return writer(tx);
      }),
    ).finally(() => {
      settled = true;
    });
    writerPromise.catch(() => undefined);

    let waited = false;
    const deadline = Date.now() + 5_000;
    while (!settled && Date.now() < deadline) {
      if (writerPid !== undefined) {
        const rows = await direct<{ waiting: boolean }[]>`
          select (
            wait_event_type = 'Lock'
            and wait_event = 'advisory'
          ) as waiting
          from pg_stat_activity
          where pid = ${writerPid}
        `;
        if (rows[0]?.waiting === true) {
          waited = true;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }

    if (!waited && settled) {
      await writerPromise;
    }
    expect(waited, "writer waited on the organisation advisory lock").toBe(true);
    expect(settled, "writer had not returned while the lock was held").toBe(false);

    release();
    await holderPromise;
    return await writerPromise;
  } finally {
    release();
    await Promise.allSettled([holderPromise, writerPromise]);
    await holder.end({ timeout: 1 });
    await writerSql.end({ timeout: 1 });
  }
}

describe("organisation lock on role writers (pins 21 to 23)", () => {
  it("pin 21: grantRole waits on the organisation lock for organisation and community roles", async () => {
    await withParish(async ({ runtime, app, direct, scope }) => {
      const owner = newId();
      const orgTarget = newId();
      const communityTarget = newId();
      const customTarget = newId();

      const deskRoleId = await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
          await addMember(tx, orgTarget);
          await addMember(tx, communityTarget);
          await addMember(tx, customTarget);
          const custom = await createCustomRole(tx, {
            now: NOW,
            key: "desk_lock_21",
            name: "Desk Lock 21",
            description: "Lock test custom role",
            permissions: ["access.users.view"],
            actorUserId: owner,
          });
          return custom.customRoleId;
        }),
      );

      const orgResult = await assertWaitsOnOrganisationLock(runtime, direct, scope, (tx) =>
        grantRole(tx, {
          now: NOW,
          userId: orgTarget,
          roleKey: "org_admin",
          customRoleId: null,
          actorUserId: owner,
        }),
      );
      expect(orgResult.scope).toBe("organisation");

      const communityResult = await assertWaitsOnOrganisationLock(runtime, direct, scope, (tx) =>
        grantRole(tx, {
          now: NOW,
          userId: communityTarget,
          roleKey: "staff",
          customRoleId: null,
          actorUserId: owner,
        }),
      );
      expect(communityResult.scope).toBe("community");

      const customResult = await assertWaitsOnOrganisationLock(runtime, direct, scope, (tx) =>
        grantRole(tx, {
          now: NOW,
          userId: customTarget,
          roleKey: null,
          customRoleId: deskRoleId,
          actorUserId: owner,
        }),
      );
      expect(customResult.scope).toBe("community");

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const orgRows = await tx<{ id: string }[]>`
            select id::text as id
            from app.organisation_role_grants
            where id = ${orgResult.grantId}::uuid
          `;
          expect(orgRows).toHaveLength(1);

          const commRows = await tx<{ id: string }[]>`
            select id::text as id
            from app.community_role_grants
            where id in (${communityResult.grantId}::uuid, ${customResult.grantId}::uuid)
          `;
          expect(commRows).toHaveLength(2);
        }),
      );
    });
  }, 20_000);

  it("pin 22: an org_admin revokeRole of an organisation role waits on the organisation lock", async () => {
    await withParish(async ({ runtime, app, direct, scope }) => {
      const owner = newId();
      const orgAdmin = newId();
      const target = newId();

      const targetGrantId = await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          await bootstrapOwner(tx, { now: NOW, userId: owner, actorUserId: owner });
          await addMember(tx, orgAdmin);
          await addMember(tx, target);
          await grantRole(tx, {
            now: NOW,
            userId: orgAdmin,
            roleKey: "org_admin",
            customRoleId: null,
            actorUserId: owner,
          });
          const billingGrant = await grantRole(tx, {
            now: NOW,
            userId: target,
            roleKey: "org_billing",
            customRoleId: null,
            actorUserId: owner,
          });
          return billingGrant.grantId;
        }),
      );

      await assertWaitsOnOrganisationLock(runtime, direct, scope, (tx) =>
        revokeRole(tx, {
          now: NOW,
          grantId: targetGrantId,
          scope: "organisation",
          actorUserId: orgAdmin,
        }),
      );

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const remaining = await tx<{ id: string }[]>`
            select id::text as id
            from app.organisation_role_grants
            where id = ${targetGrantId}::uuid
          `;
          expect(remaining).toHaveLength(0);

          const audits = await tx<{ action: string }[]>`
            select action
            from app.audit_events
            where action = 'access.role.revoked'
              and ${targetGrantId}::uuid = any(target_ids)
          `;
          expect(audits).toHaveLength(1);
        }),
      );
    });
  }, 20_000);

  it("pin 23: acceptInvitation waits on the organisation lock", async () => {
    await withParish(async ({ runtime, app, direct, scope }) => {
      // The in-memory address stub judges expiry against the wall clock, so the
      // invitation must be created with the real current time. A fixed past NOW
      // expires seven days later and makes acceptInvitation fail with wrong_address
      // before it ever reaches the organisation lock.
      const now = new Date();
      const owner = newId();
      const invitee = newId();
      const stub = new MemoryInvitationAddresses();
      const address = "invitee-pin23@example.test";
      const invId = newId();

      const created = await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          await bootstrapOwner(tx, { now, userId: owner, actorUserId: owner });
          return createInvitation(tx, stub, {
            invitationId: invId,
            actorUserId: owner,
            address,
            roleKey: "member",
            now,
          });
        }),
      );
      stub.userAddresses.set(invitee, address);

      const accepted = await assertWaitsOnOrganisationLock(runtime, direct, scope, (tx) =>
        acceptInvitation(tx, stub, {
          token: created.token,
          code: created.code,
          userId: invitee,
          now,
        }),
      );
      expect(accepted).toEqual({ invitationId: invId, communityId: scope.communityId });

      await withRequest({ requestId: REQUEST_ID }, () =>
        withAppTransaction(app, scope, async (tx) => {
          const members = await tx<{ source: string }[]>`
            select source
            from app.organisation_members
            where user_id = ${invitee}::uuid
          `;
          expect(members).toEqual([{ source: "invitation" }]);

          const grants = await tx<{ role_key: string | null }[]>`
            select role_key
            from app.community_role_grants
            where user_id = ${invitee}::uuid
          `;
          expect(grants).toEqual([{ role_key: "member" }]);
        }),
      );
    });
  }, 20_000);
});
