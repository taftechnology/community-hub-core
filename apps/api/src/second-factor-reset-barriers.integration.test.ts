import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  acceptInvitation,
  bootstrapOwner,
  createInvitation,
  grantRole,
} from "@community-hub/access";
import { addMember, MemoryInvitationAddresses } from "@community-hub/access/testing";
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
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import {
  confirmTotpSetup,
  readSession,
  refreshSession,
  startEmailOtp,
  startTotpSetup,
  verifyEmailOtp,
  type OtpMail,
  type SecondFactorNotice,
  type SecondFactorNoticeKind,
  type SessionTokens,
} from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import { accessRoutes, type AccessDeps } from "./access-routes.js";
import type { Role } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { generateTotpCode, signInWithTotpInProcess } from "./test-support/second-factor.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const ADMIN_ORIGIN = "https://admin.au.example.test";
const ADMIN_RP_ID = "admin.au.example.test";
const OPS_RP_ID = "ops.au.example.test";
const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
const RESET_PATH = "/v1/access/second-factor/reset";
const RESET_ACTION = "access.second_factor.reset";
const DENIED = "access.permission.denied";

// A poll that never finds its barrier fails the test instead of hanging it.
const POLL_CAP = 600;
const POLL_PAUSE_MS = 10;

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "app" | "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

type DirectSql = ReturnType<typeof createPlaintextDirectSql>;
type Scope = { orgId: string; communityId: string };
type Person = { userId: string; email: string; accessToken: string; refreshToken: string };
type Answer = { status: number; text: string; cacheControl: string | null };
type Solo = { sql: DirectSql; pid: number };
type Lane = { app: Solo; identity: Solo; routes: GateRoute[] };
type Snapshot = {
  totp: number;
  backup: number;
  passkeys: string[];
  sessions: string[];
  resetEvents: number;
};

type Tracked<T> = { promise: Promise<T>; readonly settled: boolean };

function track<T>(promise: Promise<T>): Tracked<T> {
  const state = { settled: false };
  const wrapped = promise.finally(() => {
    state.settled = true;
  });
  wrapped.catch(() => undefined);
  return {
    promise: wrapped,
    get settled() {
      return state.settled;
    },
  };
}

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) {
    throw new Error(`${what} was not started`);
  }
  return value;
}

class MemoryNotice implements SecondFactorNotice {
  calls: { to: string; kind: SecondFactorNoticeKind }[] = [];

  send(input: { to: string; kind: SecondFactorNoticeKind }): Promise<void> {
    this.calls.push(input);
    return Promise.resolve();
  }
}

class CapturingMail implements OtpMail {
  lastCode = "";
  send(input: { to: string; code: string }): Promise<void> {
    this.lastCode = input.code;
    return Promise.resolve();
  }
}

describe(
  "barrier tests for the admin second-factor reset (spec test 13)",
  { timeout: 60_000 },
  () => {
    // The in-memory invitation addresses (MemoryInvitationAddresses) judge expiry against the real
    // clock, as the identity SQL does, so a fixed date goes stale once the invitation's seven days
    // have passed. Every step here takes this same `now`, taken from the real clock to the minute.
    const now = new Date(Math.floor(Date.now() / 60_000) * 60_000);
    let identity: ReturnType<typeof createPlaintextIdentitySql>;
    let platform: ReturnType<typeof createPlaintextPlatformSql>;
    let app: ReturnType<typeof createPlaintextAppSql>;
    let direct: ReturnType<typeof createPlaintextDirectSql>;
    let kms: ReturnType<typeof createLocalKmsPort>;
    const notice = new MemoryNotice();
    let logged: string[] = [];
    // Connections a test opens for its own lanes and lock holders; closed after every test.
    const opened: DirectSql[] = [];

    const orgA = newId();
    const communityA = newId();
    const slugA = `rb-a-${newId().slice(-8)}`;
    const scopeA: Scope = { orgId: orgA, communityId: communityA };

    let ownerA: Person;
    let adminA: Person;
    const addresses: string[] = [];
    const userIds: string[] = [];

    function depsWith(overrides: Partial<AccessDeps>): AccessDeps {
      return {
        checkout: async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
          if (role === "identity") {
            return run(identity as never);
          }
          if (role === "platform") {
            return run(platform as never);
          }
          return run(app as never);
        },
        kms,
        keyArn: KEY_ARN,
        now: () => now,
        apiHostname: API_HOSTNAME,
        log: (message, fields) => {
          logged.push(JSON.stringify({ message, fields }));
        },
        guardLog: (message, fields) => {
          logged.push(JSON.stringify({ message, fields }));
        },
        notice,
        adminOrigin: ADMIN_ORIGIN,
        ...overrides,
      };
    }

    function inRequest<T>(run: () => Promise<T>): Promise<T> {
      return withRequest({ requestId: REQUEST_ID }, run);
    }

    // One connection that only one lane uses, so its backend pid names the lane in pg_stat_activity.
    async function solo(role: "app" | "identity"): Promise<Solo> {
      const sql = createPlaintextDirectSql(roleUrl(loadRuntime(), role));
      opened.push(sql);
      const rows = await sql<{ pid: number }[]>`select pg_backend_pid() as pid`;
      const pid = rows[0]?.pid;
      if (pid === undefined) {
        throw new Error("no backend pid");
      }
      return { sql, pid };
    }

    // A request lane: its own `app` and `identity` connection, so the request's two transactions
    // (A on `app`, B on `identity`) show up as two known backends.
    async function newLane(): Promise<Lane> {
      const laneApp = await solo("app");
      const laneIdentity = await solo("identity");
      const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
        if (role === "identity") {
          return run(laneIdentity.sql as never);
        }
        if (role === "platform") {
          return run(platform as never);
        }
        return run(laneApp.sql as never);
      };
      return { app: laneApp, identity: laneIdentity, routes: accessRoutes(depsWith({ checkout })) };
    }

    async function callReset(lane: Lane, token: string, userId: string): Promise<Answer> {
      const route = lane.routes.find((r) => r.method === "POST" && r.pattern === RESET_PATH);
      if (route === undefined) {
        throw new Error("the admin reset route is not registered");
      }
      const request = new Request(`http://127.0.0.1${RESET_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-community-hub-hostname": API_HOSTNAME,
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ communitySlug: slugA, userId }),
      });
      const response = await inRequest(() =>
        Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
      );
      return {
        status: response.status,
        text: await response.text(),
        cacheControl: response.headers.get("cache-control"),
      };
    }

    function expectAnswer(answer: Answer, status: number): void {
      expect(answer.status).toBe(status);
      expect(answer.cacheControl).toBe("no-store");
      if (status === 200) {
        expect(JSON.parse(answer.text)).toEqual({ code: expect.any(String) });
      }
    }

    // The lock-wait barrier. True once every group has a backend waiting on an advisory lock
    // (a group is one request's connections: any of them waiting counts). False when the cap runs out
    // or when one of the running operations has already returned, so a broken lock fails the
    // assertion that follows instead of hanging.
    async function waitUntilBlocked(
      groups: readonly (readonly number[])[],
      running: readonly Tracked<unknown>[],
    ): Promise<boolean> {
      for (let attempt = 0; attempt < POLL_CAP; attempt += 1) {
        if (running.some((operation) => operation.settled)) {
          return false;
        }
        const rows = await direct<{ pid: number }[]>`
        select pid
        from pg_stat_activity
        where datname = current_database()
          and wait_event_type = 'Lock'
          and wait_event = 'advisory'
      `;
        const waiting = new Set(rows.map((row) => row.pid));
        if (groups.every((group) => group.some((pid) => waiting.has(pid)))) {
          return true;
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_PAUSE_MS));
      }
      return false;
    }

    // Holds the person's `2fa:` advisory lock on its own connection until released.
    async function holdSecondFactorLock(userId: string): Promise<{ release: () => Promise<void> }> {
      const sql = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
      opened.push(sql);
      let locked!: () => void;
      const lockedPromise = new Promise<void>((resolve) => {
        locked = resolve;
      });
      let open!: () => void;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const held = sql.begin(async (tx) => {
        await tx`select pg_advisory_xact_lock(hashtextextended('2fa:' || ${userId}::text, 0))`;
        locked();
        await gate;
      });
      held.catch(() => locked());
      await lockedPromise;
      return {
        release: async () => {
          open();
          await Promise.allSettled([held]);
        },
      };
    }

    // Runs `work` in an `app` transaction on the lane's connection and keeps that transaction open
    // (so it keeps the organisation lock `work` took) until released.
    async function holdOpenTransaction<T>(
      lane: Solo,
      work: (tx: AppTransaction) => Promise<T>,
    ): Promise<{ release: () => Promise<T | undefined> }> {
      let ready!: () => void;
      const readyPromise = new Promise<void>((resolve) => {
        ready = resolve;
      });
      let open!: () => void;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const result: { value?: T } = {};
      const done = inRequest(() =>
        withAppTransaction(lane.sql, scopeA, async (tx) => {
          result.value = await work(tx);
          ready();
          await gate;
        }),
      );
      done.catch(() => ready());
      await readyPromise;
      return {
        release: async () => {
          open();
          await done;
          return result.value;
        },
      };
    }

    async function signIn(label: string): Promise<Person> {
      const email = `${label}-${newId().slice(-8)}@users.example.test`;
      addresses.push(email);
      const session: SessionTokens = await signInWithTotpInProcess(
        identity,
        kms,
        KEY_ARN,
        email,
        now,
      );
      userIds.push(session.userId);
      return {
        userId: session.userId,
        email,
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
      };
    }

    async function setFresh(userId: string, at: Date | null): Promise<void> {
      await direct`
      update identity.sessions
      set fresh_factor_at = ${at === null ? null : at.toISOString()}::timestamptz
      where user_id = ${userId} and kind = 'tenant' and revoked_at is null
    `;
    }

    async function freshAt(userId: string): Promise<Date | null> {
      const rows = await direct<{ fresh_factor_at: Date | null }[]>`
      select fresh_factor_at from identity.sessions
      where user_id = ${userId} and kind = 'tenant' and revoked_at is null
    `;
      expect(rows).toHaveLength(1);
      return rows[0]?.fresh_factor_at ?? null;
    }

    async function join(userId: string, roleKey: string | null): Promise<void> {
      await inRequest(() =>
        withAppTransaction(app, scopeA, async (tx) => {
          await addMember(tx, userId);
          if (roleKey !== null) {
            await grantRole(tx, {
              now,
              userId,
              roleKey,
              customRoleId: null,
              actorUserId: ownerA.userId,
            });
          }
        }),
      );
    }

    // A resetter with a fresh check, holding `roleKey` in the organisation.
    async function newResetter(label: string, roleKey: string): Promise<Person> {
      const person = await signIn(label);
      await join(person.userId, roleKey);
      await setFresh(person.userId, now);
      return person;
    }

    async function seedFactors(userId: string): Promise<void> {
      for (const code of ["a", "b"]) {
        await direct`
        insert into identity.backup_codes (id, user_id, code_hash, created_at)
        values (${newId()}, ${userId}, ${Buffer.from(`${code}-${newId()}`)}, ${now})
      `;
      }
      for (const rpId of [ADMIN_RP_ID, null, OPS_RP_ID]) {
        await direct`
        insert into identity.passkey_credentials (
          id, user_id, credential_id, cose_key, sign_count, rp_id, user_verified, created_at
        ) values (
          ${newId()}, ${userId}, ${Buffer.from(newId())}, ${Buffer.from(newId())}, 0,
          ${rpId}, false, ${now}
        )
      `;
      }
      await createSession(identity, kms, KEY_ARN, { userId, now, kind: "second_factor" });
    }

    // A member with every factor and session, holding `roleKey` (or none).
    async function newTarget(label: string, roleKey: string | null): Promise<Person> {
      const person = await signIn(label);
      await join(person.userId, roleKey);
      await seedFactors(person.userId);
      return person;
    }

    // A member with no confirmed factor, a second_factor session and a TOTP setup that is started
    // and waiting for the code: the state in which the person's own confirm can race a reset.
    async function newSetupTarget(label: string): Promise<{
      userId: string;
      accessToken: string;
      secret: string;
    }> {
      const email = `${label}-${newId().slice(-8)}@users.example.test`;
      addresses.push(email);
      const mail = new CapturingMail();
      await startEmailOtp(identity, kms, KEY_ARN, mail, { email, now });
      const pre = await verifyEmailOtp(identity, kms, KEY_ARN, {
        email,
        code: mail.lastCode,
        now,
      });
      if (pre === null) {
        throw new Error("verifyEmailOtp failed");
      }
      userIds.push(pre.userId);
      const started = await startTotpSetup(identity, kms, KEY_ARN, {
        accessToken: pre.accessToken,
        now,
        adminRpId: null,
      });
      if (started.outcome !== "started") {
        throw new Error(`startTotpSetup failed: ${started.outcome}`);
      }
      await join(pre.userId, "staff");
      return { userId: pre.userId, accessToken: pre.accessToken, secret: started.secret };
    }

    async function snapshot(userId: string): Promise<Snapshot> {
      const totp = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.totp_credentials where user_id = ${userId}
    `;
      const backup = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.backup_codes where user_id = ${userId}
    `;
      const passkeys = await direct<{ rp_id: string | null }[]>`
      select rp_id from identity.passkey_credentials where user_id = ${userId}
    `;
      const sessions = await direct<{ kind: string; revoked_at: Date | null }[]>`
      select kind, revoked_at from identity.sessions where user_id = ${userId}
    `;
      const events = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.second_factor_events
      where user_id = ${userId} and event = 'reset_by_admin'
    `;
      return {
        totp: totp[0]?.n ?? 0,
        backup: backup[0]?.n ?? 0,
        passkeys: passkeys.map((row) => row.rp_id ?? "legacy").sort(),
        sessions: sessions
          .map((row) => `${row.kind}:${row.revoked_at === null ? "live" : "ended"}`)
          .sort(),
        resetEvents: events[0]?.n ?? 0,
      };
    }

    async function liveRestrictedSessions(userId: string): Promise<number> {
      const rows = await direct<{ n: number }[]>`
      select count(*)::int as n from identity.sessions
      where user_id = ${userId}
        and kind in ('tenant', 'second_factor')
        and revoked_at is null
    `;
      return rows[0]?.n ?? 0;
    }

    async function auditSeq(action: string, id: string): Promise<number | undefined> {
      const rows = await withAppTransaction(
        app,
        scopeA,
        (tx) =>
          tx<{ seq: number }[]>`
          select seq::int as seq
          from app.audit_events
          where action = ${action}
            and ${id}::uuid = any(target_ids)
          order by seq desc
          limit 1
        `,
      );
      return rows[0]?.seq;
    }

    async function holdsOrgOwner(userId: string): Promise<boolean> {
      const rows = await withAppTransaction(
        app,
        scopeA,
        (tx) =>
          tx<{ n: number }[]>`
          select count(*)::int as n from app.organisation_role_grants
          where user_id = ${userId}::uuid and role_key = 'org_owner'
        `,
      );
      return (rows[0]?.n ?? 0) > 0;
    }

    // An owner's invitation to org_owner for the person, and the stub that proves the address.
    async function inviteToOwner(
      userId: string,
    ): Promise<{ stub: MemoryInvitationAddresses; token: string; code: string }> {
      const stub = new MemoryInvitationAddresses(() => now);
      const address = `rb-invite-${newId().slice(-8)}@users.example.test`;
      const created = await inRequest(() =>
        withAppTransaction(app, scopeA, (tx) =>
          createInvitation(tx, stub, {
            invitationId: newId(),
            actorUserId: ownerA.userId,
            address,
            roleKey: "org_owner",
            now,
          }),
        ),
      );
      stub.userAddresses.set(userId, address);
      return { stub, token: created.token, code: created.code };
    }

    function grantOwner(tx: AppTransaction, userId: string) {
      return grantRole(tx, {
        now,
        userId,
        roleKey: "org_owner",
        customRoleId: null,
        actorUserId: ownerA.userId,
      });
    }

    beforeAll(async () => {
      const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
      try {
        await applyProductMigrations(migration);
      } finally {
        await migration.end({ timeout: 1 });
      }

      const runtime = loadRuntime();
      identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
      platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
      app = createPlaintextAppSql(roleUrl(runtime, "app"));
      direct = createPlaintextDirectSql(runtime.productOnlyUrl);
      kms = createLocalKmsPort();
      await identity`delete from identity.identity_keys`;

      await platform.begin(async (tx) => {
        await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgA}::uuid, ${`rb-org-a-${newId().slice(-8)}`}, 'au', 'implicit')
      `;
        await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityA}::uuid, ${orgA}::uuid, ${slugA}, 'au')
      `;
      });

      ownerA = await signIn("rb-owner-a");
      await inRequest(() =>
        withAppTransaction(app, scopeA, (tx) =>
          bootstrapOwner(tx, { now, userId: ownerA.userId, actorUserId: ownerA.userId }),
        ),
      );
      await setFresh(ownerA.userId, now);

      adminA = await signIn("rb-admin-a");
      await join(adminA.userId, "org_admin");
      await setFresh(adminA.userId, now);
    });

    afterAll(async () => {
      // Other suites clear identity.users, and a row that refers to a user would block that.
      for (const table of [
        "operator_grants",
        "setup_codes",
        "backup_codes",
        "totp_credentials",
        "passkey_credentials",
        "sessions",
      ]) {
        await direct.unsafe(`delete from identity.${table} where user_id = any($1::uuid[])`, [
          userIds,
        ]);
      }
      await identity.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await app.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    });

    beforeEach(async () => {
      logged = [];
      notice.calls = [];
      await setFresh(ownerA.userId, now);
      await setFresh(adminA.userId, now);
    });

    afterEach(async () => {
      await Promise.allSettled(opened.splice(0).map((sql) => sql.end({ timeout: 1 })));
    });

    describe("13(a): a reset and the person's own TOTP confirm", () => {
      it("end in exactly one order, never a half state, whichever of the two queues first", async () => {
        for (const first of ["reset", "confirm"] as const) {
          await setFresh(ownerA.userId, now);
          const target = await newSetupTarget(`rb-13a-${first}`);
          const hold = await holdSecondFactorLock(target.userId);
          const resetLane = await newLane();
          const confirmLane = await solo("identity");
          const started: {
            reset?: Tracked<Answer>;
            confirm?: Tracked<Awaited<ReturnType<typeof confirmTotpSetup>>>;
          } = {};
          const steps = {
            reset: {
              pid: resetLane.identity.pid,
              start: () => {
                started.reset = track(callReset(resetLane, ownerA.accessToken, target.userId));
                return started.reset;
              },
            },
            confirm: {
              pid: confirmLane.pid,
              start: () => {
                started.confirm = track(
                  confirmTotpSetup(
                    confirmLane.sql,
                    kms,
                    KEY_ARN,
                    {
                      accessToken: target.accessToken,
                      now,
                      code: generateTotpCode(target.secret, now),
                      adminRpId: null,
                    },
                    { notice },
                  ),
                );
                return started.confirm;
              },
            },
          };
          const order =
            first === "reset" ? [steps.reset, steps.confirm] : [steps.confirm, steps.reset];

          try {
            for (const step of order) {
              const running = step.start();
              expect(
                await waitUntilBlocked([[step.pid]], [running]),
                `${first} first: queued`,
              ).toBe(true);
            }
            expect(must(started.reset, "reset").settled, `${first} first`).toBe(false);
            expect(must(started.confirm, "confirm").settled, `${first} first`).toBe(false);
          } finally {
            await hold.release();
            await Promise.allSettled([started.reset?.promise, started.confirm?.promise]);
          }

          const answer = await must(started.reset, "reset").promise;
          const confirmed = await must(started.confirm, "confirm").promise;
          expectAnswer(answer, 200);

          // The same end state in both orders: no factor, no live tenant or second_factor session.
          expect(await liveRestrictedSessions(target.userId), `${first} first`).toBe(0);
          const after = await snapshot(target.userId);
          expect(after.totp, `${first} first`).toBe(0);
          expect(after.backup, `${first} first`).toBe(0);
          expect(after.resetEvents, `${first} first`).toBe(1);

          const events = await direct<{ event: string; x: string }[]>`
          select event, xmin::text as x
          from identity.second_factor_events
          where user_id = ${target.userId}
            and event in ('totp_enrolled', 'reset_by_admin')
        `;
          const enrolled = events.filter((row) => row.event === "totp_enrolled");
          const resets = events.filter((row) => row.event === "reset_by_admin");
          expect(resets, `${first} first`).toHaveLength(1);
          if (confirmed.outcome === "confirmed") {
            // The confirm ran first and the reset then removed what it made.
            expect(enrolled, `${first} first`).toHaveLength(1);
            expect(Number(enrolled[0]?.x)).toBeLessThan(Number(resets[0]?.x));
          } else {
            // The reset ran first and ended the session the confirm needed.
            expect(confirmed.outcome, `${first} first`).toBe("refused");
            expect(enrolled, `${first} first`).toHaveLength(0);
          }
        }
      });
    });

    describe("13(b): an owner grants org_owner while an org_admin resets the person", () => {
      it("pin 60: the grant waits for the organisation lock the reset holds, so the reset runs first and never meets an owner", async () => {
        const target = await newTarget("rb-13b-first", "staff");
        await setFresh(adminA.userId, now);
        const before = await snapshot(target.userId);
        expect(before.totp).toBe(1);
        expect(await holdsOrgOwner(target.userId)).toBe(false);

        const hold = await holdSecondFactorLock(target.userId);
        const resetLane = await newLane();
        const grantLane = await solo("app");
        const started: {
          reset?: Tracked<Answer>;
          grant?: Tracked<{ grantId: string; scope: string }>;
        } = {};
        let grantWaited = false;
        try {
          started.reset = track(callReset(resetLane, adminA.accessToken, target.userId));
          // The reset's identity transaction B waits for the person's 2fa lock, so its
          // transaction A is open and holds the organisation lock.
          expect(
            await waitUntilBlocked([[resetLane.identity.pid]], [started.reset]),
            "the reset is blocked on the person's 2fa lock",
          ).toBe(true);

          started.grant = track(
            inRequest(() =>
              withAppTransaction(grantLane.sql, scopeA, (tx) => grantOwner(tx, target.userId)),
            ),
          );
          grantWaited = await waitUntilBlocked([[grantLane.pid]], [started.grant]);
          expect(
            started.grant.settled,
            "the grant of org_owner has not returned while the reset holds the organisation lock",
          ).toBe(false);
          expect(grantWaited, "the grant waits on the organisation advisory lock").toBe(true);
          expect(started.reset.settled).toBe(false);
        } finally {
          await hold.release();
          await Promise.allSettled([started.reset?.promise, started.grant?.promise]);
        }

        const answer = await must(started.reset, "reset").promise;
        const granted = await must(started.grant, "grant").promise;
        expectAnswer(answer, 200);

        // The reset ran first: the person was not an owner then, and is one now.
        const after = await snapshot(target.userId);
        expect(after.totp).toBe(0);
        expect(after.backup).toBe(0);
        expect(after.resetEvents).toBe(1);
        expect(await liveRestrictedSessions(target.userId)).toBe(0);
        expect(await holdsOrgOwner(target.userId)).toBe(true);
        const resetSeq = await auditSeq(RESET_ACTION, target.userId);
        const grantSeq = await auditSeq("access.role.granted", granted.grantId);
        expect(resetSeq).toBeDefined();
        expect(grantSeq).toBeDefined();
        expect(Number(resetSeq)).toBeLessThan(Number(grantSeq));
      });

      it("when the grant commits first, the org_admin's reset waits for it, then answers 403 and removes nothing", async () => {
        const target = await newTarget("rb-13b-second", "staff");
        await setFresh(adminA.userId, now);
        const before = await snapshot(target.userId);

        const grantLane = await solo("app");
        const open = await holdOpenTransaction(grantLane, (tx) => grantOwner(tx, target.userId));
        const resetLane = await newLane();
        let reset: Tracked<Answer> | undefined;
        try {
          reset = track(callReset(resetLane, adminA.accessToken, target.userId));
          expect(
            await waitUntilBlocked([[resetLane.app.pid]], [reset]),
            "the reset waits on the organisation lock the open grant holds",
          ).toBe(true);
          expect(reset.settled).toBe(false);
        } finally {
          await open.release();
          await Promise.allSettled([reset?.promise]);
        }

        expectAnswer(await must(reset, "reset").promise, 403);
        expect(await holdsOrgOwner(target.userId)).toBe(true);
        expect(await snapshot(target.userId)).toEqual(before);
        expect(await freshAt(adminA.userId)).not.toBeNull();
        expect(await auditSeq(DENIED, target.userId)).toBeDefined();
      });
    });

    describe("13(c): a refresh of the person's tenant session racing the reset", () => {
      it("leaves no tenant or second_factor session live, whichever of the two queues first", async () => {
        for (const first of ["reset", "refresh"] as const) {
          await setFresh(ownerA.userId, now);
          const target = await newTarget(`rb-13c-${first}`, "staff");
          const sessionsBefore = await direct<{ id: string }[]>`
          select id from identity.sessions
          where user_id = ${target.userId} and kind in ('tenant', 'second_factor') and revoked_at is null
        `;
          expect(sessionsBefore.length, `${first} first`).toBeGreaterThanOrEqual(2);

          const hold = await holdSecondFactorLock(target.userId);
          const resetLane = await newLane();
          const refreshLane = await solo("identity");
          const started: {
            reset?: Tracked<Answer>;
            refresh?: Tracked<SessionTokens | null>;
          } = {};
          const steps = {
            reset: {
              pid: resetLane.identity.pid,
              start: () => {
                // The reset names the person in upper case in one of the two rounds: the lock it
                // waits for is the same one, so both requests queue behind the held lock.
                started.reset = track(
                  callReset(
                    resetLane,
                    ownerA.accessToken,
                    first === "refresh" ? target.userId.toUpperCase() : target.userId,
                  ),
                );
                return started.reset;
              },
            },
            refresh: {
              pid: refreshLane.pid,
              start: () => {
                started.refresh = track(
                  refreshSession(refreshLane.sql, kms, KEY_ARN, {
                    refreshToken: target.refreshToken,
                    now,
                  }),
                );
                return started.refresh;
              },
            },
          };
          const order =
            first === "reset" ? [steps.reset, steps.refresh] : [steps.refresh, steps.reset];

          try {
            for (const step of order) {
              const running = step.start();
              expect(
                await waitUntilBlocked([[step.pid]], [running]),
                `${first} first: queued`,
              ).toBe(true);
            }
            expect(must(started.reset, "reset").settled, `${first} first`).toBe(false);
            expect(must(started.refresh, "refresh").settled, `${first} first`).toBe(false);
          } finally {
            await hold.release();
            await Promise.allSettled([started.reset?.promise, started.refresh?.promise]);
          }

          expectAnswer(await must(started.reset, "reset").promise, 200);
          const refreshed = await must(started.refresh, "refresh").promise;

          expect(await liveRestrictedSessions(target.userId), `${first} first`).toBe(0);
          const stillLive = await direct<{ id: string }[]>`
          select id from identity.sessions
          where user_id = ${target.userId}
            and id = any(${sessionsBefore.map((row) => row.id)}::uuid[])
            and revoked_at is null
        `;
          expect(stillLive, `${first} first`).toHaveLength(0);
          // Neither the old access token nor the one the racing refresh handed out reads a session.
          expect(
            await readSession(identity, kms, KEY_ARN, { accessToken: target.accessToken, now }),
            `${first} first`,
          ).toBeNull();
          if (refreshed !== null) {
            expect(
              await readSession(identity, kms, KEY_ARN, {
                accessToken: refreshed.accessToken,
                now,
              }),
              `${first} first`,
            ).toBeNull();
          }
          expect((await snapshot(target.userId)).totp, `${first} first`).toBe(0);
        }
      });
    });

    describe("canonical lock keys: a reset that names the person in upper case", () => {
      it("waits on the person's held lower-case 2fa: lock, then completes", async () => {
        await setFresh(ownerA.userId, now);
        const target = await newTarget("rb-pin73", "staff");
        const hold = await holdSecondFactorLock(target.userId);
        const lane = await newLane();
        let running: Tracked<Answer> | undefined;
        try {
          running = track(callReset(lane, ownerA.accessToken, target.userId.toUpperCase()));
          expect(await waitUntilBlocked([[lane.identity.pid]], [running]), "queued").toBe(true);
          expect(running.settled).toBe(false);
          expect((await snapshot(target.userId)).totp).toBe(1);
        } finally {
          await hold.release();
          await Promise.allSettled([running?.promise]);
        }

        expectAnswer(await must(running, "reset").promise, 200);
        const after = await snapshot(target.userId);
        expect(after.totp).toBe(0);
        expect(after.resetEvents).toBe(1);
        expect(await liveRestrictedSessions(target.userId)).toBe(0);
      });
    });

    describe("13(d): two admins resetting each other at once", () => {
      it("both finish or one is refused, and nothing deadlocks", async () => {
        const first = await newResetter("rb-13d-x", "org_admin");
        const second = await newResetter("rb-13d-y", "org_admin");
        const hold = await holdSecondFactorLock(first.userId);
        const laneFirst = await newLane();
        const laneSecond = await newLane();
        const started: { a?: Tracked<Answer>; b?: Tracked<Answer> } = {};
        try {
          started.a = track(callReset(laneFirst, first.accessToken, second.userId));
          started.b = track(callReset(laneSecond, second.accessToken, first.userId));
          // One request waits for the held 2fa lock in its identity transaction, the other for the
          // organisation lock in its app transaction: each request has a backend blocked.
          expect(
            await waitUntilBlocked(
              [
                [laneFirst.app.pid, laneFirst.identity.pid],
                [laneSecond.app.pid, laneSecond.identity.pid],
              ],
              [started.a, started.b],
            ),
            "both requests are blocked",
          ).toBe(true);
          expect(started.a.settled).toBe(false);
          expect(started.b.settled).toBe(false);
        } finally {
          await hold.release();
          await Promise.allSettled([started.a?.promise, started.b?.promise]);
        }

        const answers = [
          await must(started.a, "first").promise,
          await must(started.b, "second").promise,
        ];
        const statuses = answers.map((answer) => answer.status).sort();
        for (const status of statuses) {
          expect([200, 403]).toContain(status);
        }
        expect(statuses).toContain(200);
        // A deadlock (40P01) would end one request in the route's 500 path.
        expect(logged.filter((line) => line.includes('"status":500'))).toHaveLength(0);
        expect(logged.filter((line) => line.includes("40P01"))).toHaveLength(0);

        // Whoever was reset has no tenant or second_factor session left and no TOTP.
        for (const [index, answer] of answers.entries()) {
          const resetPerson = index === 0 ? second : first;
          if (answer.status === 200) {
            expect(await liveRestrictedSessions(resetPerson.userId)).toBe(0);
            expect((await snapshot(resetPerson.userId)).totp).toBe(0);
          }
        }
      });
    });

    describe("13(e): the person accepts an invitation to org_owner while an org_admin resets them", () => {
      it("the reset runs first when it holds the organisation lock: the accept waits, and the owner is made afterwards", async () => {
        const target = await newTarget("rb-13e-first", "staff");
        await setFresh(adminA.userId, now);
        const invitation = await inviteToOwner(target.userId);
        const hold = await holdSecondFactorLock(target.userId);
        const resetLane = await newLane();
        const acceptLane = await solo("app");
        const started: { reset?: Tracked<Answer>; accept?: Tracked<{ invitationId: string }> } = {};
        try {
          started.reset = track(callReset(resetLane, adminA.accessToken, target.userId));
          expect(
            await waitUntilBlocked([[resetLane.identity.pid]], [started.reset]),
            "the reset is blocked on the person's 2fa lock",
          ).toBe(true);

          started.accept = track(
            inRequest(() =>
              withAppTransaction(acceptLane.sql, scopeA, (tx) =>
                acceptInvitation(tx, invitation.stub, {
                  token: invitation.token,
                  code: invitation.code,
                  userId: target.userId,
                  now,
                }),
              ),
            ),
          );
          const waited = await waitUntilBlocked([[acceptLane.pid]], [started.accept]);
          expect(
            started.accept.settled,
            "the accept has not returned while the reset holds the organisation lock",
          ).toBe(false);
          expect(waited, "the accept waits on the organisation advisory lock").toBe(true);
        } finally {
          await hold.release();
          await Promise.allSettled([started.reset?.promise, started.accept?.promise]);
        }

        expectAnswer(await must(started.reset, "reset").promise, 200);
        await must(started.accept, "accept").promise;

        const after = await snapshot(target.userId);
        expect(after.totp).toBe(0);
        expect(after.resetEvents).toBe(1);
        expect(await holdsOrgOwner(target.userId)).toBe(true);
        const resetSeq = await auditSeq(RESET_ACTION, target.userId);
        const acceptSeq = await auditSeq("access.invitation.accepted", target.userId);
        expect(resetSeq).toBeDefined();
        expect(acceptSeq).toBeDefined();
        expect(Number(resetSeq)).toBeLessThan(Number(acceptSeq));
      });

      it("when the accept commits first, the reset waits for it, then answers 403 and removes nothing", async () => {
        const target = await newTarget("rb-13e-second", "staff");
        await setFresh(adminA.userId, now);
        const before = await snapshot(target.userId);
        const invitation = await inviteToOwner(target.userId);

        const acceptLane = await solo("app");
        const open = await holdOpenTransaction(acceptLane, (tx) =>
          acceptInvitation(tx, invitation.stub, {
            token: invitation.token,
            code: invitation.code,
            userId: target.userId,
            now,
          }),
        );
        const resetLane = await newLane();
        let reset: Tracked<Answer> | undefined;
        try {
          reset = track(callReset(resetLane, adminA.accessToken, target.userId));
          expect(
            await waitUntilBlocked([[resetLane.app.pid]], [reset]),
            "the reset waits on the organisation lock the open accept holds",
          ).toBe(true);
          expect(reset.settled).toBe(false);
        } finally {
          await open.release();
          await Promise.allSettled([reset?.promise]);
        }

        expectAnswer(await must(reset, "reset").promise, 403);
        expect(await holdsOrgOwner(target.userId)).toBe(true);
        expect(await snapshot(target.userId)).toEqual(before);
        expect(await freshAt(adminA.userId)).not.toBeNull();
        expect(await auditSeq(DENIED, target.userId)).toBeDefined();
      });
    });
  },
);
