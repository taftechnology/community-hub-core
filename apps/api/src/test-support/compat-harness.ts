import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { KmsPort } from "@community-hub/crypto";

// A structural stand-in for the postgres client the plaintext constructors return.
type Sql = ReturnType<typeof import("@community-hub/db").createAppSql>;
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter } from "@community-hub/forms";
import { createFilesService } from "@community-hub/files";
import { FakeObjectStore, FakePublicFileCdn } from "@community-hub/files/test-support";
import { withRequest } from "@community-hub/kernel";
import { createPerson, hidePerson } from "@community-hub/people";

import { createDeferredTracker } from "../deferred.js";
import { matchRoute, type GateRoute } from "../gate.js";
import { createRecordsSealer } from "../records-sealer.js";
import { memberHandlers, type MemberRouteDeps } from "../member-routes.js";
import type { CompatDeps } from "../compat/router.js";
import { CLOCK, IP_SENTINEL } from "./forms-public-harness.js";

// Shared set-up for the compatibility router's integration files: real Postgres through the three
// roles, a local KMS, the member handlers and the router's deps. Everything is synthetic.

export const ZONE = "example.test";
export const KEY_ARN = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;
export const REQUEST_ID = "88888888-8888-4888-8888-888888888888";
export { CLOCK, IP_SENTINEL };

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../packages/db/test/.runtime.json",
);

export type CompatWorld = { orgId: string; communityId: string; slug: string; host: string };
export type Sent = { to: string; code: string; purpose: string; siteTitle?: string | undefined };
export type Answer = {
  status: number;
  headers: Headers;
  text: string;
  json: Record<string, unknown> | null;
};

/** The test-only constructors, passed in by the test file so this file needs no lint exemption. */
export type CompatLibs = {
  createLocalKmsPort: () => KmsPort;
  createPlaintextDirectSql: (url: string) => Sql;
  createPlaintextAppSql: (url: string) => Sql;
  createPlaintextIdentitySql: (url: string) => Sql;
  createPlaintextPlatformSql: (url: string) => Sql;
};

export function createCompatHarness(libs: CompatLibs) {
  const {
    createLocalKmsPort,
    createPlaintextDirectSql,
    createPlaintextAppSql,
    createPlaintextIdentitySql,
    createPlaintextPlatformSql,
  } = libs;
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as {
    productOnlyUrl: string;
    passwords: { app: string; identity: string; platform: string };
  };
  const roleUrl = (role: "app" | "identity" | "platform") =>
    `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;
  const direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  const app = createPlaintextAppSql(roleUrl("app"));
  const identity = createPlaintextIdentitySql(roleUrl("identity"));
  const platform = createPlaintextPlatformSql(roleUrl("platform"));
  const kms = createLocalKmsPort();
  const sfx = newId().slice(-8);
  const sent: Sent[] = [];
  const logs: { message: string; fields: unknown }[] = [];
  const deleted: { to: string; siteTitle: string }[] = [];
  const deferred = createDeferredTracker();
  // The files service over an in-memory object store, for the certificate PDFs.
  const store = new FakeObjectStore();
  const cdn = new FakePublicFileCdn();
  const filesFor = (sql: unknown) => createFilesService({ sql: sql as Sql, store, cdn });
  let counter = 0;
  let planCounter = 0;
  let routes: readonly GateRoute[] = [];

  const checkout: MemberRouteDeps["checkout"] = async (role, run) => {
    const db = role === "app" ? app : role === "identity" ? identity : platform;
    return run(db as never);
  };

  const memberDeps: MemberRouteDeps = {
    checkout,
    kms: () => kms,
    keyArn: KEY_ARN,
    mail: {
      send(message) {
        sent.push({
          to: message.to,
          code: message.code,
          purpose: message.purpose,
          siteTitle: message.siteTitle,
        });
        return Promise.resolve();
      },
    },
    accountMail: {
      sendDeleted(message) {
        deleted.push(message);
        return Promise.resolve();
      },
      sendPasskeyAdded: () => Promise.resolve(),
      sendPasskeyReset: () => Promise.resolve(),
    },
    now: () => new Date(),
    apiHostname: "au.api.example.test",
    log: (message, fields) => {
      logs.push({ message, fields });
    },
    report: (message, fields) => {
      logs.push({ message, fields });
    },
    guardLog: (message, fields) => {
      logs.push({ message, fields });
    },
    config: { limiterKey: new Uint8Array(32).fill(7) },
    limiter: (sql) =>
      createFormsRateLimiter({
        sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
        now: () => new Date(),
      }),
    deferred,
    records: {
      sealer: createRecordsSealer({ kms: () => kms, keyArn: KEY_ARN }),
      files: filesFor,
    },
  };

  const compatDeps: CompatDeps = {
    checkout,
    communityHostZone: ZONE,
    log: (message, fields) => {
      logs.push({ message, fields });
    },
  };

  const handlers = memberHandlers(memberDeps);

  async function world(
    label: string,
    entitled = true,
    engagement = true,
    households = true,
  ): Promise<CompatWorld> {
    const orgId = newId();
    const communityId = newId();
    const slug = `cr-${label}-${sfx}`;
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${slug}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${slug}, 'au')
      `;
    });
    planCounter += 1;
    const planKey = `synth_cr_${planCounter}_${sfx}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: [
        ...(entitled
          ? [
              { key: "mobile.listing", limit: null },
              { key: "module.forms", limit: null },
            ]
          : []),
        ...(engagement ? [{ key: "module.engagement", limit: null }] : []),
        ...(households ? [{ key: "people.households", limit: null }] : []),
      ],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${slug}`}, ${`sub_${slug}`}, 'active')
    `;
    return { orgId, communityId, slug, host: `${slug}.${ZONE}` };
  }

  function address(): string {
    counter += 1;
    return `cr.${counter}.${sfx}@example.test`;
  }

  async function contact(
    w: Pick<CompatWorld, "orgId" | "communityId">,
    options: { email: string; phone?: string | null; hidden?: boolean; name?: [string, string] },
  ): Promise<string> {
    return withRequest({ requestId: REQUEST_ID }, () =>
      withAppTransaction(app, w, async (tx) => {
        const made = await createPerson(tx, kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: true,
          householdId: null,
          dateOfBirth: null,
          givenName: options.name?.[0] ?? "Pat",
          familyName: options.name?.[1] ?? "Parishioner",
          email: options.email,
          phone: options.phone ?? null,
          actorUserId: null,
          source: "manual",
        });
        if (options.hidden === true) {
          await hidePerson(tx, { personId: made.personId, actorUserId: newId() });
        }
        return made.personId;
      }),
    );
  }

  async function drain(): Promise<void> {
    await deferred.drain(2_000, (ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  /** A request through the router's own routes, as the gate would hand it over. */
  async function call(
    target: { host: string },
    method: string,
    pathname: string,
    options: {
      json?: unknown;
      raw?: string | FormData;
      headers?: Record<string, string>;
    } = {},
  ): Promise<Answer> {
    const route = matchRoute(routes, method, pathname.split("?")[0] ?? pathname);
    if (route === undefined) {
      throw new Error(`no route ${method} ${pathname}`);
    }
    const body =
      options.raw !== undefined
        ? options.raw
        : options.json === undefined
          ? undefined
          : JSON.stringify(options.json);
    const response = await withRequest({ requestId: REQUEST_ID }, () =>
      Promise.resolve(
        route.handle(
          new Request(`http://127.0.0.1${pathname}`, {
            method,
            headers: {
              "x-community-hub-hostname": target.host,
              "x-community-hub-client-ip": IP_SENTINEL,
              ...options.headers,
            },
            ...(body === undefined ? {} : { body }),
          }),
          { billing: route.billing, pattern: route.pattern },
        ),
      ),
    );
    const text = await response.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = text === "" ? null : (JSON.parse(text) as Record<string, unknown>);
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, text, json };
  }

  async function codeFor(w: CompatWorld, email: string): Promise<string> {
    sent.length = 0;
    const answer = await call(w, "POST", "/api/mobile/auth/send-otp", { json: { email } });
    if (answer.status !== 200) {
      throw new Error(`send-otp answered ${answer.status}`);
    }
    await drain();
    const mail = sent.find((s) => s.to === email.toLowerCase());
    if (mail === undefined) {
      throw new Error("no code was sent");
    }
    return mail.code;
  }

  async function signIn(
    w: CompatWorld,
    email: string,
  ): Promise<{ token: string; userId: string; json: Record<string, unknown> }> {
    const code = await codeFor(w, email);
    const answer = await call(w, "POST", "/api/mobile/auth/verify-otp", { json: { email, code } });
    if (answer.status !== 200 || answer.json === null) {
      throw new Error(`verify-otp answered ${answer.status}`);
    }
    const body = answer.json as { token: string; user: { id: string } };
    return { token: body.token, userId: body.user.id, json: answer.json };
  }

  return {
    runtime,
    direct,
    app,
    identity,
    platform,
    kms,
    sfx,
    sent,
    logs,
    deleted,
    deferred,
    store,
    filesFor,
    checkout,
    memberDeps,
    compatDeps,
    handlers,
    world,
    address,
    contact,
    drain,
    call,
    codeFor,
    signIn,
    setRoutes(next: readonly GateRoute[]) {
      routes = next;
    },
    async start() {
      await applyProductMigrations(direct);
      await direct`delete from identity.identity_keys`;
    },
    async stop() {
      await app.end({ timeout: 1 });
      await identity.end({ timeout: 1 });
      await platform.end({ timeout: 1 });
      await direct.end({ timeout: 1 });
    },
  };
}
