import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import type { KmsPort } from "@community-hub/crypto";
import {
  applyProductMigrations,
  newId,
  withAppTransaction,
  type AppTransaction,
  type createAppSql,
  type createDirectSql,
  type createIdentitySql,
  type createPlatformSql,
} from "@community-hub/db";
import {
  createEnquiriesRepository,
  createFormsRepository,
  createOriginsRepository,
  createRecipientsRepository,
  createSubmissionsRepository,
} from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";

import type { Role } from "../checkout.js";
import type { GateRoute } from "../gate.js";
import {
  enquiriesChildViewRoutes,
  type ChildViewRouteDeps,
} from "../enquiries-child-view-routes.js";
import { enquiriesRoutes } from "../enquiries-routes.js";
import { formsPublicRoutes } from "../forms-public-routes.js";
import { formsRoutes } from "../forms-routes.js";
import { startServer } from "../server.js";
import {
  API_HOSTNAME,
  CLOCK,
  arn,
  createHarness,
  envFor,
  type Answer,
  type Harness,
  type Scope,
  type World,
} from "./forms-public-harness.js";
import { signInWithTotpInProcess } from "./second-factor.js";

/**
 * Shared set-up for the enquiries integration files: every forms route (public, staff, inbox and
 * the child View) on one server, real Postgres through the roles, the real community key session
 * over a local KMS that counts its calls, and staff users with sessions. Synthetic data only.
 */

const REQUEST_ID = "77777777-7777-4777-8777-777777777777";

export type Session = { userId: string; accessToken: string };

export const kmsCalls = { decrypt: 0, generateDataKey: 0 };

/**
 * What the test files hand in: the test-only constructors lint keeps out of `src`, and a KMS that
 * counts the organisation's keys (every request also reads the identity key for its session).
 */
export type EnquiriesLib = {
  addMember: (tx: AppTransaction, userId: string) => Promise<unknown>;
  newKms: () => KmsPort;
  plaintext: {
    app: (url: string) => never;
    direct: (url: string) => never;
    identity: (url: string) => never;
    platform: (url: string) => never;
  };
};

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; identity: string; platform: string };
};

export async function createEnquiriesHarness(
  port: number,
  lib: EnquiriesLib,
  /** Further routes served on the same server, built from the shared staff deps. */
  extra?: (context: {
    staffDeps: {
      checkout: <T>(role: Role, run: (sql: never) => Promise<T>) => Promise<T>;
      kms: KmsPort;
      keyArn: string;
      now: () => Date;
      apiHostname: string;
      log: (message: string, fields?: Record<string, unknown>) => void;
      guardLog: (message: string, fields: Record<string, unknown>) => void;
    };
  }) => GateRoute[],
) {
  const runtimePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../../packages/db/test/.runtime.json",
  );
  const runtime = JSON.parse(readFileSync(runtimePath, "utf8")) as Runtime;
  const url = (role: "app" | "identity" | "platform") =>
    `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;

  type Direct = ReturnType<typeof createDirectSql>;
  const migration = lib.plaintext.direct(runtime.productOnlyUrl) as Direct;
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }

  const identity = lib.plaintext.identity(url("identity")) as ReturnType<typeof createIdentitySql>;
  const platform = lib.plaintext.platform(url("platform")) as ReturnType<typeof createPlatformSql>;
  const app = lib.plaintext.app(url("app")) as ReturnType<typeof createAppSql>;
  const direct = lib.plaintext.direct(runtime.productOnlyUrl) as Direct;
  const kms = lib.newKms();
  await identity`delete from identity.identity_keys`;

  const h: Harness = createHarness({ app, platform, kms, port });
  const log: { message: string; fields: unknown }[] = [];
  const userIds: string[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  const staffDeps = {
    checkout,
    kms,
    keyArn: arn(),
    now: h.now,
    apiHostname: API_HOSTNAME,
    log: (message: string, fields?: Record<string, unknown>) => {
      log.push({ message, fields });
    },
    guardLog: (message: string, fields: Record<string, unknown>) => {
      log.push({ message, fields });
    },
  };

  const enquiriesPorts = (sql: unknown) => ({
    enquiries: createEnquiriesRepository({
      sql: sql as typeof app,
      clock: h.clock,
      sealer: h.sealer,
    }),
    submissions: createSubmissionsRepository({ sql: sql as typeof app, clock: h.clock }),
  });

  // The route deps the server is built from. The files service and the test-only seams are read at
  // request time, so a test can unset `files` or set a seam and restore it in a `finally`.
  const adultRouteDeps = { ...staffDeps, ports: enquiriesPorts, files: h.deps.files };
  const childRouteDeps: ChildViewRouteDeps = {
    ...staffDeps,
    sealer: h.sealer,
    files: h.deps.files,
  };

  // The form routes' deps, built once like the two above, so a test can unset `files` and restore it.
  const formsRouteDeps = {
    ...staffDeps,
    // The form delete releases its attachments through the same files service as the reads.
    files: h.deps.files,
    ports: (sql: unknown) => ({
      forms: createFormsRepository({ sql: sql as typeof app, clock: h.clock }),
      recipients: createRecipientsRepository({ sql: sql as typeof app }),
      origins: createOriginsRepository({ sql: sql as typeof app }),
    }),
  };

  let server: Server | undefined;

  async function start(): Promise<void> {
    server = startServer({
      env: envFor(port),
      routes: [
        ...formsPublicRoutes(h.deps),
        ...formsRoutes(formsRouteDeps),
        ...enquiriesRoutes(adultRouteDeps),
        ...enquiriesChildViewRoutes(childRouteDeps),
        ...(extra === undefined ? [] : extra({ staffDeps })),
      ],
    });
    const listening = server;
    await new Promise<void>((resolve, reject) => {
      if (listening.listening) {
        resolve();
        return;
      }
      listening.once("listening", () => resolve());
      listening.once("error", reject);
    });
  }

  async function stop(): Promise<void> {
    if (server !== undefined) {
      const closing = server;
      await new Promise<void>((resolve) => {
        closing.closeAllConnections?.();
        closing.close(() => resolve());
      });
    }
    for (const uid of userIds) {
      await identity`delete from identity.backup_codes where user_id = ${uid}::uuid`;
      await identity`delete from identity.totp_credentials where user_id = ${uid}::uuid`;
      await identity`delete from identity.sessions where user_id = ${uid}::uuid`;
      await identity`delete from identity.users where id = ${uid}::uuid`;
    }
    await identity`delete from identity.identity_keys`;
    await direct.end({ timeout: 1 });
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  }

  async function post(
    pathName: string,
    body: unknown,
    token?: string,
    hostname: string = API_HOSTNAME,
  ): Promise<Answer> {
    const headers = new Headers({
      "content-type": "application/json",
      "x-community-hub-hostname": hostname,
    });
    if (token !== undefined) {
      headers.set("authorization", `Bearer ${token}`);
    }
    const response = await fetch(`http://127.0.0.1:${port}${pathName}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    return { status: response.status, text: await response.text(), headers: response.headers };
  }

  function inScope<T>(scope: Scope, run: Parameters<typeof withAppTransaction<T>>[2]): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
  }

  async function slugOf(scope: Scope): Promise<string> {
    const rows = await platform<{ slug: string }[]>`
      select slug from platform.communities where id = ${scope.communityId}::uuid
    `;
    return rows[0]!.slug;
  }

  /** What a successful second-step sign-in leaves on a session. */
  async function setFresh(userId: string, at: Date | null): Promise<void> {
    await direct`
      update identity.sessions
      set fresh_factor_at = ${at === null ? null : at.toISOString()}::timestamptz
      where user_id = ${userId} and revoked_at is null
    `;
  }

  async function setRecovery(userId: string): Promise<void> {
    await direct`
      update identity.sessions
      set recovery_until = ${new Date(h.now().getTime() + 3_600_000).toISOString()}::timestamptz
      where user_id = ${userId} and revoked_at is null
    `;
  }

  async function freshAt(userId: string): Promise<Date | null> {
    const rows = await direct<{ fresh_factor_at: Date | null }[]>`
      select fresh_factor_at from identity.sessions where user_id = ${userId} and revoked_at is null
    `;
    return rows[0]?.fresh_factor_at ?? null;
  }

  async function signIn(label: string): Promise<Session> {
    const session = await signInWithTotpInProcess(
      identity,
      kms,
      arn(),
      `enq-${label}-${newId().slice(-8)}@example.test`,
      CLOCK,
    );
    userIds.push(session.userId);
    await setFresh(session.userId, h.now());
    return { userId: session.userId, accessToken: session.accessToken };
  }

  /** The community's first user: owner of the organisation and Community Admin there. */
  async function owner(scope: Scope): Promise<Session> {
    const session = await signIn("owner");
    await inScope(scope, (tx) =>
      bootstrapOwner(tx, { now: CLOCK, userId: session.userId, actorUserId: session.userId }),
    );
    return session;
  }

  async function withRole(
    scope: Scope,
    actor: Session,
    label: string,
    role: { builtIn: string } | { permissions: string[] },
  ): Promise<Session> {
    const session = await signIn(label);
    await inScope(scope, async (tx) => {
      await lib.addMember(tx, session.userId);
      if ("builtIn" in role) {
        await grantRole(tx, {
          now: CLOCK,
          userId: session.userId,
          roleKey: role.builtIn,
          customRoleId: null,
          actorUserId: actor.userId,
        });
        return;
      }
      const made = await createCustomRole(tx, {
        now: CLOCK,
        key: `r_${newId().slice(-10)}`,
        name: `Role ${label}`,
        description: "Enquiries test role",
        permissions: role.permissions,
        actorUserId: actor.userId,
      });
      await grantRole(tx, {
        now: CLOCK,
        userId: session.userId,
        roleKey: null,
        customRoleId: made.customRoleId,
        actorUserId: actor.userId,
      });
    });
    return session;
  }

  async function publishedVersionId(scope: Scope, formId: string): Promise<string> {
    const rows = await direct<{ id: string }[]>`
      select id::text as id from app.form_versions
      where org_id = ${scope.orgId}::uuid and form_id = ${formId}::uuid and state = 'published'
    `;
    return rows[0]!.id;
  }

  /**
   * Stores one submission through the real sealer and repository, at a chosen instant. Faster than
   * the public route and free of its limiter, for tests that need many rows or exact times.
   */
  async function seed(
    world: World,
    options: {
      at?: Date;
      child?: boolean;
      answers: Record<string, unknown>;
      restricted?: Record<string, unknown>;
      email?: string;
    },
  ): Promise<{ id: string; reference: string }> {
    const repo = createSubmissionsRepository({
      sql: app,
      clock: { now: () => options.at ?? h.now() },
    });
    const versionId = await publishedVersionId(world.scope, world.formId);
    return inScope(world.scope, async (tx) => {
      const session = await h.sealer.openOrCreate(tx);
      const stored = await repo.insertIn(tx, session, {
        formId: world.formId,
        versionId,
        token: newId(),
        isChild: options.child === true,
        confidential: options.child === true ? {} : options.answers,
        restricted: options.restricted ?? {},
        childAnswers:
          options.child === true ? { ...options.answers, ...(options.restricted ?? {}) } : null,
        email: options.email,
      });
      return { id: stored.id, reference: stored.reference };
    });
  }

  async function auditRows(orgId: string, like = "forms.%") {
    return direct<
      {
        action: string;
        purpose: string;
        actor_id: string | null;
        target_ids: string[];
        text: string;
      }[]
    >`
      select action, purpose, actor_id::text as actor_id, target_ids::text[] as target_ids,
             to_jsonb(a)::text as text
      from app.audit_events a
      where org_id = ${orgId}::uuid and action like ${like}
      order by seq
    `;
  }

  async function submissionCount(scope: Scope): Promise<number> {
    const rows = await direct<{ n: string }[]>`
      select count(*)::text as n from app.form_submissions
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
    return Number(rows[0]?.n);
  }

  return {
    h,
    app,
    platform,
    identity,
    direct,
    kms,
    log,
    start,
    stop,
    routes: { adult: adultRouteDeps, child: childRouteDeps, forms: formsRouteDeps },
    post,
    inScope,
    slugOf,
    setFresh,
    setRecovery,
    freshAt,
    signIn,
    owner,
    withRole,
    seed,
    auditRows,
    submissionCount,
    resetKms(): void {
      kmsCalls.decrypt = 0;
      kmsCalls.generateDataKey = 0;
    },
  };
}

export type EnquiriesHarness = Awaited<ReturnType<typeof createEnquiriesHarness>>;
