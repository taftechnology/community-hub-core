import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootstrapOwner, createCustomRole, grantRole } from "@community-hub/access";
import { addMember } from "@community-hub/access/testing";
import {
  formDetailJson,
  formsDeleteResponse,
  formsInstallReadyMadeResponse,
  formsListResponse,
  formsOriginsResponse,
  formsRecipientCandidatesResponse,
} from "@community-hub/contracts/forms";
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
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import {
  createFormsRepository,
  createOriginsRepository,
  ensureSystemFormIn,
  createRecipientsRepository,
} from "@community-hub/forms";
import { withRequest } from "@community-hub/kernel";
import { createHousehold, createPerson } from "@community-hub/people";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Role } from "./checkout.js";
import { readServiceEnv, type ServiceEnv } from "./env.js";
import { formsRoutes, type FormsPorts } from "./forms-routes.js";
import { startServer } from "./server.js";
import { signInWithTotpInProcess } from "./test-support/second-factor.js";

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");

const API_HOSTNAME = "au.api.example.test";
const PORT = 18561;
const REQUEST_ID = "66666666-6666-4666-8666-666666666666";
const BASE = "/v1/forms";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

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

function secretArn(name: string): string {
  return [
    "arn",
    "aws",
    "secretsmanager",
    "ap-southeast-2",
    ["12", "34", "56", "78", "90", "12"].join(""),
    `secret:${name}`,
  ].join(":");
}

function envFor(port: number): ServiceEnv {
  const read = readServiceEnv(
    {
      PORT: String(port),
      PGPORT: "5432",
      AWS_REGION: "ap-southeast-2",
      NODE_ENV: "test",
      COMMUNITY_HUB_ENVIRONMENT: "staging",
      API_HOSTNAME,
      AUTH_HOSTNAME: "auth.au.example.test",
      WEBHOOKS_HOSTNAME: "webhooks.au.example.test",
      OPS_HOSTNAME: "ops.au.example.test",
      PGHOST: "127.0.0.1",
      PGDATABASE: "hub_product_only",
      PGUSER_APP: "app",
      PGUSER_IDENTITY: "identity",
      PGUSER_PLATFORM: "platform",
      PGPASSWORD_APP: "pw-app",
      PGPASSWORD_IDENTITY: "pw-identity",
      PGPASSWORD_PLATFORM: "pw-platform",
      ENVELOPE_KEY_ARN: KEY_ARN,
      APP_SECRET_ARN: secretArn("app"),
      IDENTITY_SECRET_ARN: secretArn("identity"),
      PLATFORM_SECRET_ARN: secretArn("platform"),
    },
    pem,
  );
  if (!read.ok) {
    throw new Error("synthetic env");
  }
  return read.env;
}

type Answer = { status: number; text: string; headers: Headers };

async function post(pathName: string, body: unknown, token?: string): Promise<Answer> {
  const headers = new Headers({
    "content-type": "application/json",
    "x-community-hub-hostname": API_HOSTNAME,
  });
  if (token !== undefined) {
    headers.set("authorization", `Bearer ${token}`);
  }
  const response = await fetch(`http://127.0.0.1:${PORT}${pathName}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

function json<T>(answer: Answer): T {
  return JSON.parse(answer.text) as T;
}

const CLOCK = new Date("2026-12-15T02:00:00Z");

type Scope = { orgId: string; communityId: string };
type Session = { userId: string; accessToken: string };
type Detail = ReturnType<typeof formDetailJson.parse>;

/** Every forms route, the way a client calls it. */
const ROUTES = [
  "list",
  "get",
  "create",
  "save-draft",
  "publish",
  "set-status",
  "duplicate",
  "delete",
  "recipient-candidates",
  "origins/get",
  "origins/save",
  "install-ready-made",
] as const;
type RouteName = (typeof ROUTES)[number];
const WRITES: readonly RouteName[] = [
  "create",
  "save-draft",
  "publish",
  "set-status",
  "duplicate",
  "delete",
  "origins/save",
  "install-ready-made",
];

function textField(label = "Subject") {
  return { key: newId(), type: "text", label };
}

function definitionOf(fields: unknown[] = [textField()]) {
  return { fields, confirmationMessage: "Thank you." };
}

beforeAll(async () => {
  const migration = createPlaintextDirectSql(loadRuntime().productOnlyUrl);
  try {
    await applyProductMigrations(migration);
  } finally {
    await migration.end({ timeout: 1 });
  }
});

describe("forms staff routes real-database integration", { timeout: 180_000 }, () => {
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let server: Server;
  const userIds: string[] = [];
  const capturedLogs: unknown[] = [];

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    return run(app as never);
  };

  let tick = 0;
  // The flag the publish check and the builder read see. Read at each request through the getter below.
  let uploadsOn = false;
  const now = () => new Date(CLOCK.getTime() + tick++);

  function portsFor(sql: unknown): FormsPorts {
    const typed = sql as typeof app;
    return {
      forms: createFormsRepository({ sql: typed, clock: { now } }),
      recipients: createRecipientsRepository({ sql: typed }),
      origins: createOriginsRepository({ sql: typed }),
    };
  }

  const deps = () => ({
    checkout,
    kms,
    keyArn: KEY_ARN,
    now,
    apiHostname: API_HOSTNAME,
    log: (message: string, fields?: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
    guardLog: (message: string, fields: Record<string, unknown>) => {
      capturedLogs.push({ message, fields });
    },
    ports: portsFor,
    get uploadsEnabled() {
      return uploadsOn;
    },
  });

  async function signIn(email: string): Promise<Session> {
    const session = await signInWithTotpInProcess(identity, kms, KEY_ARN, email, CLOCK);
    userIds.push(session.userId);
    return session;
  }

  function inScope<T>(scope: Scope, run: (tx: AppTransaction) => Promise<T>): Promise<T> {
    return withRequest({ requestId: REQUEST_ID }, () => withAppTransaction(app, scope, run));
  }

  beforeAll(async () => {
    const runtime = loadRuntime();
    identity = createPlaintextIdentitySql(roleUrl(runtime, "identity"));
    platform = createPlaintextPlatformSql(roleUrl(runtime, "platform"));
    app = createPlaintextAppSql(roleUrl(runtime, "app"));
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;

    server = startServer({ env: envFor(PORT), routes: formsRoutes(deps()) });
    await new Promise<void>((resolve, reject) => {
      if (server.listening) {
        resolve();
        return;
      }
      server.once("listening", () => resolve());
      server.once("error", reject);
    });
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      });
    }
    for (const uid of userIds) {
      await identity`delete from identity.backup_codes where user_id = ${uid}::uuid`;
      await identity`delete from identity.totp_credentials where user_id = ${uid}::uuid`;
      await identity`delete from identity.sessions where user_id = ${uid}::uuid`;
      await identity`delete from identity.users where id = ${uid}::uuid`;
    }
    await identity`delete from identity.identity_keys`;
    await direct?.end({ timeout: 1 });
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await app.end({ timeout: 1 });
  });

  async function newOrg(
    label: string,
    options: { entitlements: readonly string[]; stripeStatus: string; communities: number },
  ) {
    const orgId = newId();
    const tag = orgId.slice(-12);
    const slug = `frm-${label}-${tag}`;
    const communityIds = Array.from({ length: options.communities }, () => newId());
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${slug}, 'au', 'implicit')
      `;
      for (const [index, communityId] of communityIds.entries()) {
        await tx`
          insert into platform.communities (id, organisation_id, slug, region)
          values (${communityId}::uuid, ${orgId}::uuid, ${index === 0 ? slug : `${slug}-${index + 1}`}, 'au')
        `;
      }
    });
    const planKey = `synth_forms_plan_${tag}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: options.entitlements.map((key) => ({ key, limit: null })),
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${newId().replaceAll("-", "")}`}, ${`sub_${newId().replaceAll("-", "")}`}, ${options.stripeStatus})
    `;
    const scopes: Scope[] = communityIds.map((communityId) => ({ orgId, communityId }));
    const owner = await signIn(`frm-owner-${label}-${tag}@example.test`);
    await inScope(scopes[0] as Scope, (tx) =>
      bootstrapOwner(tx, { now: CLOCK, userId: owner.userId, actorUserId: owner.userId }),
    );
    return { orgId, tag, slug, slug2: `${slug}-2`, scopes, owner };
  }

  type Org = Awaited<ReturnType<typeof newOrg>>;

  async function holder(org: Org, key: string, permissions: string[]): Promise<Session> {
    const session = await signIn(`frm-${key}-${org.tag}@example.test`);
    await inScope(org.scopes[0] as Scope, async (tx) => {
      const role = await createCustomRole(tx, {
        now: CLOCK,
        key,
        name: `Role ${key}`,
        description: "Forms routes test role",
        permissions,
        actorUserId: org.owner.userId,
      });
      await addMember(tx, session.userId);
      await grantRole(tx, {
        now: CLOCK,
        userId: session.userId,
        roleKey: null,
        customRoleId: role.customRoleId,
        actorUserId: org.owner.userId,
      });
    });
    return session;
  }

  async function builtInHolder(org: Org, key: string, roleKey: string): Promise<Session> {
    const session = await signIn(`frm-${key}-${org.tag}@example.test`);
    await inScope(org.scopes[0] as Scope, async (tx) => {
      await addMember(tx, session.userId);
      await grantRole(tx, {
        now: CLOCK,
        userId: session.userId,
        roleKey,
        customRoleId: null,
        actorUserId: org.owner.userId,
      });
    });
    return session;
  }

  type World = Awaited<ReturnType<typeof buildWorld>>;
  let world: World;

  async function buildWorld() {
    const on = ["module.forms"] as const;
    const a = await newOrg("a", { entitlements: on, stripeStatus: "active", communities: 2 });
    const b = await newOrg("b", { entitlements: on, stripeStatus: "active", communities: 1 });
    const n = await newOrg("n", { entitlements: [], stripeStatus: "active", communities: 1 });
    const r = await newOrg("r", { entitlements: on, stripeStatus: "canceled", communities: 1 });
    const s = await newOrg("s", { entitlements: on, stripeStatus: "active", communities: 1 });
    const l = await newOrg("l", { entitlements: on, stripeStatus: "active", communities: 1 });
    await platform`
      update platform.communities
      set suspended_at = now(), suspended_reason = 'other'
      where id = ${(s.scopes[0] as Scope).communityId}::uuid
    `;
    return {
      a,
      b,
      n,
      r,
      s,
      l,
      manager: await holder(a, "frm_manager", ["forms.manage"]),
      viewer: await holder(a, "frm_viewer", ["enquiries.view"]),
      both: await holder(a, "frm_both", ["forms.manage", "enquiries.view"]),
      none: await holder(a, "frm_none", ["people.view"]),
      editor: await builtInHolder(a, "frm_editor", "content_editor"),
      noneN: await holder(n, "frm_none_n", ["people.view"]),
    };
  }

  beforeAll(async () => {
    world = await buildWorld();
  }, 240_000);

  const unique = (prefix: string) => `${prefix} ${newId().slice(-6)}`;

  async function createForm(
    token: string,
    slug: string,
    overrides: Record<string, unknown> = {},
  ): Promise<Detail> {
    const answer = await post(
      `${BASE}/create`,
      { communitySlug: slug, title: unique("Form"), definition: definitionOf(), ...overrides },
      token,
    );
    expect(answer.status, answer.text).toBe(200);
    return formDetailJson.parse(json(answer));
  }

  async function publishForm(token: string, slug: string, form: Detail): Promise<Detail> {
    const answer = await post(
      `${BASE}/publish`,
      { communitySlug: slug, formId: form.id, expectedRowVersion: form.rowVersion },
      token,
    );
    expect(answer.status, answer.text).toBe(200);
    return formDetailJson.parse(json(answer));
  }

  function bodyFor(route: RouteName, slug: string, form: Detail): Record<string, unknown> {
    switch (route) {
      case "list":
      case "recipient-candidates":
      case "origins/get":
      case "install-ready-made":
        return { communitySlug: slug };
      case "get":
      case "duplicate":
      case "delete":
        return { communitySlug: slug, formId: form.id };
      case "create":
        return { communitySlug: slug, title: unique("Form"), definition: definitionOf() };
      case "save-draft":
        return {
          communitySlug: slug,
          formId: form.id,
          expectedRowVersion: form.rowVersion,
          title: unique("Form"),
          definition: definitionOf(),
        };
      case "publish":
        return { communitySlug: slug, formId: form.id, expectedRowVersion: form.rowVersion };
      case "set-status":
        return { communitySlug: slug, formId: form.id, action: "archive" };
      case "origins/save":
        return {
          communitySlug: slug,
          origins: [`https://${unique("ok").replace(" ", "-")}.example.org`],
        };
    }
  }

  async function auditRows(orgId: string) {
    return direct<{ action: string; actor_id: string; target_ids: string[]; purpose: string }[]>`
      select action, actor_id::text as actor_id, target_ids::text[] as target_ids, purpose
      from app.audit_events
      where org_id = ${orgId}::uuid and action like 'forms.%'
      order by seq
    `;
  }

  async function formCount(scope: Scope): Promise<number> {
    const rows = await direct<{ n: string }[]>`
      select count(*)::text as n from app.forms
      where org_id = ${scope.orgId}::uuid and community_id = ${scope.communityId}::uuid
    `;
    return Number(rows[0]?.n);
  }

  async function seedSubmission(scope: Scope, form: Detail): Promise<void> {
    const versionId = (
      await direct<{ id: string }[]>`
        select id::text as id from app.form_versions
        where org_id = ${scope.orgId}::uuid and form_id = ${form.id}::uuid and state = 'published'
      `
    )[0]!.id;
    await inScope(
      scope,
      (tx) => tx`
        insert into app.form_submissions (
          org_id, community_id, id, form_id, version_id, reference, token, is_minor,
          submitted_at, answers
        ) values (
          current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
          ${newId()}::uuid, ${form.id}::uuid, ${versionId}::uuid,
          ${`20261215-${newId()
            .slice(-6)
            .toUpperCase()
            .replace(/[01OI]/g, "2")}`},
          ${newId()}::uuid, false, ${CLOCK}, ${Buffer.from([1, 2, 3])}
        )
      `,
    );
  }

  // ---- the permission, on every route ---------------------------------------------------------

  for (const route of ROUTES) {
    it(`pin 13: ${route} needs forms.manage: a caller without it gets 403 and one denial row, a holder is answered`, async () => {
      const { a, manager, viewer, none } = world;
      const form = await createForm(a.owner.accessToken, a.slug);
      for (const refused of [viewer, none]) {
        const before = (await auditRows(a.orgId)).filter(
          (r) => r.action === "forms.permission.denied" && r.actor_id === refused.userId,
        ).length;
        const res = await post(
          `${BASE}/${route}`,
          bodyFor(route, a.slug, form),
          refused.accessToken,
        );
        expect(res.status, `${route} refused`).toBe(403);
        expect(res.text, `${route} refused`).toBe("");
        const after = (await auditRows(a.orgId)).filter(
          (r) => r.action === "forms.permission.denied" && r.actor_id === refused.userId,
        );
        expect(after.length).toBe(before + 1);
        expect(after.at(-1)?.target_ids).toEqual([a.orgId, (a.scopes[0] as Scope).communityId]);
      }
      const allowed = await post(
        `${BASE}/${route}`,
        bodyFor(route, a.slug, form),
        manager.accessToken,
      );
      expect(allowed.status, `${route} allowed: ${allowed.text}`).toBe(200);
    });
  }

  it("a request with no session is 401, with no body is 400 after the session, with a stranger's slug is 403", async () => {
    const { a, none } = world;
    expect((await post(`${BASE}/list`, { communitySlug: a.slug })).status).toBe(401);
    expect((await post(`${BASE}/list`, {}, a.owner.accessToken)).status).toBe(400);
    expect(
      (await post(`${BASE}/list`, { communitySlug: a.slug, extra: 1 }, a.owner.accessToken)).status,
    ).toBe(400);
    expect(
      (await post(`${BASE}/list`, { communitySlug: "no-such-community" }, none.accessToken)).status,
    ).toBe(403);
  });

  // ---- entitlement before permission ----------------------------------------------------------

  it("pin 18: without module.forms every route is 403 for a caller with or without the permission, and no denial row is written", async () => {
    const { n, noneN } = world;
    const ghost = newId();
    const ghostForm = { id: ghost, rowVersion: 1 } as Detail;
    const before = (await auditRows(n.orgId)).length;
    for (const route of ROUTES) {
      for (const token of [n.owner.accessToken, noneN.accessToken]) {
        const res = await post(`${BASE}/${route}`, bodyFor(route, n.slug, ghostForm), token);
        expect(res.status, route).toBe(403);
        expect(res.text, route).toBe("");
      }
    }
    expect((await auditRows(n.orgId)).slice(before)).toEqual([]);
  });

  // ---- billing --------------------------------------------------------------------------------

  it("pin 27: a read-only community refuses every forms write with 402 and a suspended one with 423, and reads still answer", async () => {
    const { r, s } = world;
    const ghostForm = { id: newId(), rowVersion: 1 } as Detail;
    for (const [org, status] of [
      [r, 402],
      [s, 423],
    ] as const) {
      const before = await formCount(org.scopes[0] as Scope);
      for (const route of WRITES) {
        const res = await post(
          `${BASE}/${route}`,
          bodyFor(route, org.slug, ghostForm),
          org.owner.accessToken,
        );
        expect(res.status, `${org.slug} ${route}`).toBe(status);
      }
      expect(await formCount(org.scopes[0] as Scope)).toBe(before);
      const read = await post(`${BASE}/list`, { communitySlug: org.slug }, org.owner.accessToken);
      expect(read.status).toBe(200);
      expect(
        (await post(`${BASE}/origins/get`, { communitySlug: org.slug }, org.owner.accessToken))
          .status,
      ).toBe(200);
    }
  });

  // ---- saving, limits and the date kind --------------------------------------------------------

  it("pin 54: a form with 61 answerable fields, a choice with 101 options or a 201st form is refused with 422 form_limit and nothing is saved", async () => {
    const { a, l } = world;
    const sixtyOne = Array.from({ length: 61 }, (_, i) => textField(`Question ${i}`));
    const tooMany = await post(
      `${BASE}/create`,
      { communitySlug: a.slug, title: unique("Big"), definition: definitionOf(sixtyOne) },
      a.owner.accessToken,
    );
    expect(tooMany.status).toBe(422);
    expect(json<{ error: string }>(tooMany).error).toBe("form_limit");

    const options = Array.from({ length: 101 }, (_, i) => ({
      value: `v${i}`,
      label: `Option ${i}`,
    }));
    const bigChoice = await post(
      `${BASE}/create`,
      {
        communitySlug: a.slug,
        title: unique("Choice"),
        definition: definitionOf([{ key: newId(), type: "dropdown", label: "Pick", options }]),
      },
      a.owner.accessToken,
    );
    expect(bigChoice.status).toBe(422);
    expect(json<{ error: string }>(bigChoice).error).toBe("form_limit");

    const scope = l.scopes[0] as Scope;
    await inScope(
      scope,
      (tx) => tx`
      insert into app.forms (
        org_id, community_id, id, slug, title, status, created_by, created_at, updated_at, row_version
      )
      select current_setting('app.org_id')::uuid, current_setting('app.community_id')::uuid,
             gen_random_uuid(), 'bulk-' || g, 'Bulk ' || g, 'draft',
             ${l.owner.userId}::uuid, ${CLOCK}, ${CLOCK}, 1
      from generate_series(1, 200) g
    `,
    );
    expect(await formCount(scope)).toBe(200);
    const over = await post(
      `${BASE}/create`,
      { communitySlug: l.slug, title: unique("Over"), definition: definitionOf() },
      l.owner.accessToken,
    );
    expect(over.status).toBe(422);
    expect(json<{ error: string }>(over).error).toBe("form_limit");
    expect(await formCount(scope)).toBe(200);
  });

  it("a nested section and a restricted field with a contact mapping are 422 with field keys only, and nothing is saved", async () => {
    const { a } = world;
    const before = await formCount(a.scopes[0] as Scope);
    const innerKey = newId();
    const nested = await post(
      `${BASE}/create`,
      {
        communitySlug: a.slug,
        title: unique("Nested"),
        definition: definitionOf([
          {
            key: newId(),
            type: "section",
            label: "Outer",
            layout: { columns: 2 },
            fields: [{ key: innerKey, type: "section", label: "Inner", layout: { columns: 2 } }],
          },
        ]),
      },
      a.owner.accessToken,
    );
    expect(nested.status).toBe(422);
    expect(json<{ error: string }>(nested).error).toBe("invalid_definition");

    const mappedKey = newId();
    const mapped = await post(
      `${BASE}/create`,
      {
        communitySlug: a.slug,
        title: unique("Mapped"),
        definition: definitionOf([
          {
            key: mappedKey,
            type: "email",
            label: "Email",
            classification: "restricted",
            mapping: "email",
          },
        ]),
      },
      a.owner.accessToken,
    );
    expect(mapped.status).toBe(422);
    const refusal = json<{ error: string; fields?: string[] }>(mapped);
    expect(refusal.error).toBe("mapping_restricted");
    expect(refusal.fields).toEqual([mappedKey]);
    expect(mapped.text).not.toContain("Email");
    expect(await formCount(a.scopes[0] as Scope)).toBe(before);
  });

  it("pin 97: a date field without a date kind is refused on save-draft and on publish with 422 date_kind_required", async () => {
    const { a } = world;
    const dateKey = newId();
    const created = await createForm(a.owner.accessToken, a.slug);
    const save = await post(
      `${BASE}/save-draft`,
      {
        communitySlug: a.slug,
        formId: created.id,
        expectedRowVersion: created.rowVersion,
        title: created.title,
        definition: definitionOf([{ key: dateKey, type: "date", label: "When" }]),
      },
      a.owner.accessToken,
    );
    expect(save.status).toBe(422);
    expect(json<{ error: string; fields?: string[] }>(save)).toEqual({
      error: "date_kind_required",
      fields: [dateKey],
    });

    // A draft that reached the database without one (an older save) is refused at publish.
    await inScope(
      a.scopes[0] as Scope,
      (tx) => tx`
        update app.form_versions
        set definition = ${JSON.stringify(definitionOf([{ key: dateKey, type: "date", label: "When" }]))}::text::jsonb
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and form_id = ${created.id}::uuid and state = 'draft'
      `,
    );
    const publish = await post(
      `${BASE}/publish`,
      { communitySlug: a.slug, formId: created.id, expectedRowVersion: created.rowVersion },
      a.owner.accessToken,
    );
    expect(publish.status).toBe(422);
    expect(json<{ error: string }>(publish).error).toBe("date_kind_required");
    const after = await post(
      `${BASE}/get`,
      { communitySlug: a.slug, formId: created.id },
      a.owner.accessToken,
    );
    expect(formDetailJson.parse(json(after)).status).toBe("draft");
  });

  it("FU-16 route: a draft save with a forward-reference rule and a publish with four file fields are 422 with the code and element keys, and no option value or label", async () => {
    const { a } = world;
    const scope = a.scopes[0] as Scope;
    const before = await formCount(scope);
    const created = await createForm(a.owner.accessToken, a.slug);

    const sourceKey = newId();
    const dependantKey = newId();
    const forward = await post(
      `${BASE}/save-draft`,
      {
        communitySlug: a.slug,
        formId: created.id,
        expectedRowVersion: created.rowVersion,
        title: created.title,
        definition: definitionOf([
          {
            key: dependantKey,
            type: "text",
            label: "Sentinel Dependant",
            visibleWhen: {
              field: sourceKey,
              operator: "equals",
              values: ["sentinel-option-alpha"],
            },
          },
          {
            key: sourceKey,
            type: "dropdown",
            label: "Sentinel Source",
            options: [{ value: "sentinel-option-alpha", label: "Sentinel Option Alpha" }],
          },
        ]),
      },
      a.owner.accessToken,
    );
    expect(forward.status).toBe(422);
    expect(json<{ error: string; fields?: string[] }>(forward)).toEqual({
      error: "rule_forward_reference",
      fields: [dependantKey],
    });
    for (const secret of [
      "sentinel-option-alpha",
      "Sentinel Option Alpha",
      "Sentinel Source",
      "Sentinel Dependant",
    ]) {
      expect(forward.text).not.toContain(secret);
    }

    // Four file fields reached the draft row (an older save): publish refuses the fourth by key.
    const fileKeys = [newId(), newId(), newId(), newId()];
    const files = fileKeys.map((fileKey, i) => ({
      key: fileKey,
      type: "file",
      label: `Sentinel Upload ${i + 1}`,
    }));
    await inScope(
      scope,
      (tx) => tx`
        update app.form_versions
        set definition = ${JSON.stringify(definitionOf(files))}::text::jsonb
        where org_id = current_setting('app.org_id')::uuid
          and community_id = current_setting('app.community_id')::uuid
          and form_id = ${created.id}::uuid and state = 'draft'
      `,
    );
    const publish = await post(
      `${BASE}/publish`,
      { communitySlug: a.slug, formId: created.id, expectedRowVersion: created.rowVersion },
      a.owner.accessToken,
    );
    expect(publish.status).toBe(422);
    expect(json<{ error: string; fields?: string[] }>(publish)).toEqual({
      error: "form_limit",
      fields: [fileKeys[3]],
    });
    expect(publish.text).not.toContain("Sentinel Upload");
    expect(await formCount(scope)).toBe(before + 1);
  });

  it("FU-16 route: every new definition code is a 422 with that code, the element keys and no value or label", async () => {
    const { a } = world;
    const created = await createForm(a.owner.accessToken, a.slug);
    const option = { value: "sentinel-option-alpha", label: "Sentinel Option Alpha" };
    const source = (k: string, extra: Record<string, unknown> = {}) => ({
      key: k,
      type: "dropdown",
      label: "Sentinel Source",
      options: [option],
      ...extra,
    });
    const dependant = (k: string, visibleWhen: unknown) => ({
      key: k,
      type: "text",
      label: "Sentinel Dependant",
      visibleWhen,
    });
    const ruleOn = (field: string, operator = "equals", values = ["sentinel-option-alpha"]) => ({
      field,
      operator,
      values,
    });
    // One save per code. Fresh keys each time. Every case is refused, so the draft row never changes.
    // uploads_unavailable is raised by publish, not by a save, so it has its own test below.
    const cases = (): { code: string; fields: unknown[]; want: string[] }[] => {
      const s = newId();
      const d = newId();
      const fileKeys = [newId(), newId(), newId(), newId()];
      const repeaterKey = newId();
      const columnKey = newId();
      return [
        {
          code: "rule_invalid",
          fields: [source(s), dependant(d, { ...ruleOn(s), operator: "bad" })],
          want: [d],
        },
        {
          code: "rule_unknown_field",
          fields: [source(s), dependant(d, ruleOn(newId()))],
          want: [d],
        },
        { code: "rule_self_reference", fields: [source(s, { visibleWhen: ruleOn(s) })], want: [s] },
        {
          code: "rule_forward_reference",
          fields: [dependant(d, ruleOn(s)), source(s)],
          want: [d],
        },
        {
          code: "rule_source_type",
          fields: [{ key: s, type: "text", label: "Sentinel Source" }, dependant(d, ruleOn(s))],
          want: [d],
        },
        {
          code: "rule_source_restricted",
          fields: [source(s, { classification: "restricted" }), dependant(d, ruleOn(s))],
          want: [d],
        },
        {
          code: "rule_source_in_repeater",
          fields: [
            {
              key: repeaterKey,
              type: "repeater",
              label: "Sentinel Repeater",
              columns: [
                { key: columnKey, type: "dropdown", label: "Sentinel Column", options: [option] },
              ],
            },
            dependant(d, ruleOn(columnKey)),
          ],
          want: [d],
        },
        {
          code: "rule_on_repeater_column",
          fields: [
            {
              key: repeaterKey,
              type: "repeater",
              label: "Sentinel Repeater",
              columns: [
                {
                  key: columnKey,
                  type: "text",
                  label: "Sentinel Column",
                  visibleWhen: ruleOn(s),
                },
              ],
            },
          ],
          want: [columnKey],
        },
        {
          code: "rule_unknown_option",
          fields: [source(s), dependant(d, ruleOn(s, "equals", ["sentinel-option-beta"]))],
          want: [d],
        },
        {
          code: "rule_operator_mismatch",
          fields: [source(s), dependant(d, ruleOn(s, "includes"))],
          want: [d],
        },
        {
          code: "file_field_invalid",
          fields: [{ key: fileKeys[0], type: "file", label: "Sentinel Upload", options: [option] }],
          want: [fileKeys[0]!],
        },
        {
          code: "form_limit",
          fields: fileKeys.map((fileKey, i) => ({
            key: fileKey,
            type: "file",
            label: `Sentinel Upload ${i + 1}`,
          })),
          want: [fileKeys[3]!],
        },
      ];
    };
    const secrets = [
      "sentinel-option-alpha",
      "sentinel-option-beta",
      "Sentinel Option Alpha",
      "Sentinel Source",
      "Sentinel Dependant",
      "Sentinel Column",
      "Sentinel Upload",
    ];
    for (const { code, fields, want } of cases()) {
      const answer = await post(
        `${BASE}/save-draft`,
        {
          communitySlug: a.slug,
          formId: created.id,
          expectedRowVersion: created.rowVersion,
          title: created.title,
          definition: definitionOf(fields),
        },
        a.owner.accessToken,
      );
      expect(answer.status, `${code}: ${answer.text}`).toBe(422);
      expect(json<{ error: string; fields?: string[] }>(answer), code).toEqual({
        error: code,
        fields: want,
      });
      for (const secret of secrets) {
        expect(answer.text, `${code} must not echo ${secret}`).not.toContain(secret);
      }
    }
  });

  it("FU-16 route: uploads_unavailable is a 422", async () => {
    const { a } = world;
    const created = await createForm(a.owner.accessToken, a.slug);
    const field = { key: newId(), type: "file", label: "Sentinel Upload" };
    const saved = await post(
      `${BASE}/save-draft`,
      {
        communitySlug: a.slug,
        formId: created.id,
        expectedRowVersion: created.rowVersion,
        title: created.title,
        definition: definitionOf([field]),
      },
      a.owner.accessToken,
    );
    expect(saved.status, saved.text).toBe(200);
    const draft = formDetailJson.parse(json(saved));
    const publish = await post(
      `${BASE}/publish`,
      { communitySlug: a.slug, formId: created.id, expectedRowVersion: draft.rowVersion },
      a.owner.accessToken,
    );
    expect(publish.status).toBe(422);
    expect(json<{ error: string; fields?: string[] }>(publish)).toEqual({
      error: "uploads_unavailable",
    });
    expect(publish.text).not.toContain("Sentinel Upload");
    const after = await post(
      `${BASE}/get`,
      { communitySlug: a.slug, formId: created.id },
      a.owner.accessToken,
    );
    expect(formDetailJson.parse(json(after)).status).toBe("draft");
  });

  it("FU-23 route: uploads_available follows the flag, and a publish with a file field waits for it", async () => {
    const { a } = world;
    const created = await createForm(a.owner.accessToken, a.slug);
    const flagRead = async (): Promise<boolean> => {
      const answer = await post(
        `${BASE}/get`,
        { communitySlug: a.slug, formId: created.id },
        a.owner.accessToken,
      );
      expect(answer.status, answer.text).toBe(200);
      return json<{ uploads_available: boolean }>(answer).uploads_available;
    };
    const field = { key: newId(), type: "file", label: "Sentinel Upload" };
    const save = await post(
      `${BASE}/save-draft`,
      {
        communitySlug: a.slug,
        formId: created.id,
        expectedRowVersion: created.rowVersion,
        title: created.title,
        definition: definitionOf([field]),
      },
      a.owner.accessToken,
    );
    expect(save.status, save.text).toBe(200);
    const draft = formDetailJson.parse(json(save));
    const publish = () =>
      post(
        `${BASE}/publish`,
        { communitySlug: a.slug, formId: created.id, expectedRowVersion: draft.rowVersion },
        a.owner.accessToken,
      );

    expect(await flagRead()).toBe(false);
    expect((await publish()).status).toBe(422);

    uploadsOn = true;
    try {
      expect(await flagRead()).toBe(true);
      const published = await publish();
      expect(published.status, published.text).toBe(200);
      const detail = formDetailJson.parse(json(published));
      expect(detail.status).toBe("active");
      expect(detail.published?.number).toBe(1);
    } finally {
      uploadsOn = false;
    }
  });

  it("FU-16 publish refuses a file field inside a section while uploads are off", async () => {
    const { a } = world;
    const created = await createForm(a.owner.accessToken, a.slug);
    const field = { key: newId(), type: "file", label: "Sentinel Upload" };
    const section = { key: newId(), type: "section", label: "Sentinel Section", fields: [field] };
    const saved = await post(
      `${BASE}/save-draft`,
      {
        communitySlug: a.slug,
        formId: created.id,
        expectedRowVersion: created.rowVersion,
        title: created.title,
        definition: definitionOf([section]),
      },
      a.owner.accessToken,
    );
    expect(saved.status, saved.text).toBe(200);
    const draft = formDetailJson.parse(json(saved));
    const publish = await post(
      `${BASE}/publish`,
      { communitySlug: a.slug, formId: created.id, expectedRowVersion: draft.rowVersion },
      a.owner.accessToken,
    );
    expect(publish.status, publish.text).toBe(422);
    expect(json<{ error: string }>(publish)).toEqual({ error: "uploads_unavailable" });
    expect(publish.text).not.toContain("Sentinel Upload");
    const after = await post(
      `${BASE}/get`,
      { communitySlug: a.slug, formId: created.id },
      a.owner.accessToken,
    );
    expect(formDetailJson.parse(json(after)).status).toBe("draft");
  });

  it("FU-16 setting a form with a file field active while uploads are off is 422 uploads_unavailable", async () => {
    const { a } = world;
    const created = await createForm(a.owner.accessToken, a.slug);
    const field = { key: newId(), type: "file", label: "Sentinel Upload" };
    const saved = await post(
      `${BASE}/save-draft`,
      {
        communitySlug: a.slug,
        formId: created.id,
        expectedRowVersion: created.rowVersion,
        title: created.title,
        definition: definitionOf([field]),
      },
      a.owner.accessToken,
    );
    expect(saved.status, saved.text).toBe(200);
    const draft = formDetailJson.parse(json(saved));
    const move = (action: string): Promise<Answer> =>
      post(
        `${BASE}/set-status`,
        { communitySlug: a.slug, formId: created.id, action },
        a.owner.accessToken,
      );

    uploadsOn = true;
    try {
      await publishForm(a.owner.accessToken, a.slug, draft);
    } finally {
      uploadsOn = false;
    }
    expect(formDetailJson.parse(json(await move("deactivate"))).status).toBe("inactive");

    const refused = await move("activate");
    expect(refused.status, refused.text).toBe(422);
    expect(json<{ error: string }>(refused)).toEqual({ error: "uploads_unavailable" });
    expect(refused.text).not.toContain("Sentinel Upload");
    const after = await post(
      `${BASE}/get`,
      { communitySlug: a.slug, formId: created.id },
      a.owner.accessToken,
    );
    expect(formDetailJson.parse(json(after)).status).toBe("inactive");
  });

  it("FU-16 a form with a file field can be set active once the flag is on, and a form with no file field always can", async () => {
    const { a } = world;
    const withFile = await createForm(a.owner.accessToken, a.slug);
    const field = { key: newId(), type: "file", label: "Sentinel Upload" };
    const saved = await post(
      `${BASE}/save-draft`,
      {
        communitySlug: a.slug,
        formId: withFile.id,
        expectedRowVersion: withFile.rowVersion,
        title: withFile.title,
        definition: definitionOf([field]),
      },
      a.owner.accessToken,
    );
    expect(saved.status, saved.text).toBe(200);
    uploadsOn = true;
    try {
      const live = await publishForm(
        a.owner.accessToken,
        a.slug,
        formDetailJson.parse(json(saved)),
      );
      expect(live.status).toBe("active");
      const off = await post(
        `${BASE}/set-status`,
        { communitySlug: a.slug, formId: withFile.id, action: "deactivate" },
        a.owner.accessToken,
      );
      expect(formDetailJson.parse(json(off)).status).toBe("inactive");
      const on = await post(
        `${BASE}/set-status`,
        { communitySlug: a.slug, formId: withFile.id, action: "activate" },
        a.owner.accessToken,
      );
      expect(on.status, on.text).toBe(200);
      expect(formDetailJson.parse(json(on)).status).toBe("active");
    } finally {
      uploadsOn = false;
    }

    const plain = await publishForm(
      a.owner.accessToken,
      a.slug,
      await createForm(a.owner.accessToken, a.slug),
    );
    const stopped = await post(
      `${BASE}/set-status`,
      { communitySlug: a.slug, formId: plain.id, action: "deactivate" },
      a.owner.accessToken,
    );
    expect(formDetailJson.parse(json(stopped)).status).toBe("inactive");
    const restarted = await post(
      `${BASE}/set-status`,
      { communitySlug: a.slug, formId: plain.id, action: "activate" },
      a.owner.accessToken,
    );
    expect(restarted.status, restarted.text).toBe(200);
    expect(formDetailJson.parse(json(restarted)).status).toBe("active");
  });

  // ---- behaviour ------------------------------------------------------------------------------

  it("publish makes the form active and retires the previous version; a stale row version is 409", async () => {
    const { a } = world;
    const created = await createForm(a.owner.accessToken, a.slug);
    expect(created.status).toBe("draft");
    expect(created.published).toBeNull();
    const first = await publishForm(a.owner.accessToken, a.slug, created);
    expect(first.status).toBe("active");
    expect(first.published?.number).toBe(1);
    expect(first.draft).toBeNull();

    const edited = await post(
      `${BASE}/save-draft`,
      {
        communitySlug: a.slug,
        formId: first.id,
        expectedRowVersion: first.rowVersion,
        title: first.title,
        definition: definitionOf([textField("Second")]),
      },
      a.owner.accessToken,
    );
    expect(edited.status, edited.text).toBe(200);
    const draft = formDetailJson.parse(json(edited));
    // Saving never changes the Active switch.
    expect(draft.status).toBe("active");
    expect(draft.draft?.number).toBe(2);
    const second = await publishForm(a.owner.accessToken, a.slug, draft);
    expect(second.published?.number).toBe(2);
    const states = await direct<{ number: number; state: string }[]>`
      select number, state from app.form_versions
      where org_id = ${a.orgId}::uuid and form_id = ${first.id}::uuid order by number
    `;
    expect(states.map((row) => `${row.number}:${row.state}`)).toEqual(["1:retired", "2:published"]);

    const stale = await post(
      `${BASE}/publish`,
      { communitySlug: a.slug, formId: first.id, expectedRowVersion: first.rowVersion },
      a.owner.accessToken,
    );
    expect(stale.status).toBe(409);
    expect(json<{ error: string }>(stale).error).toBe("stale");
  });

  it("set-status moves a form between active, inactive and archived, and refuses a move that does not apply", async () => {
    const { a } = world;
    const live = await publishForm(
      a.owner.accessToken,
      a.slug,
      await createForm(a.owner.accessToken, a.slug),
    );
    const move = async (action: string): Promise<Answer> =>
      post(
        `${BASE}/set-status`,
        { communitySlug: a.slug, formId: live.id, action },
        a.owner.accessToken,
      );
    expect(formDetailJson.parse(json(await move("deactivate"))).status).toBe("inactive");
    expect((await move("deactivate")).status).toBe(400);
    expect(formDetailJson.parse(json(await move("activate"))).status).toBe("active");
    expect(formDetailJson.parse(json(await move("archive"))).status).toBe("archived");
    expect(formDetailJson.parse(json(await move("restore"))).status).toBe("inactive");
  });

  it("duplicate is a draft with new keys and no recipients, never public", async () => {
    const { a, both } = world;
    const source = await publishForm(
      a.owner.accessToken,
      a.slug,
      await createForm(a.owner.accessToken, a.slug, { recipientUserIds: [both.userId] }),
    );
    expect(source.recipientUserIds).toEqual([both.userId]);
    const res = await post(
      `${BASE}/duplicate`,
      { communitySlug: a.slug, formId: source.id },
      a.owner.accessToken,
    );
    expect(res.status, res.text).toBe(200);
    const copy = formDetailJson.parse(json(res));
    expect(copy.status).toBe("draft");
    expect(copy.published).toBeNull();
    expect(copy.title).toBe(`${source.title} (Copy)`);
    expect(copy.recipientUserIds).toEqual([]);
    const sourceKeys = JSON.stringify(source.published?.definition);
    const copyKey = (copy.draft?.definition["fields"] as { key: string }[])[0]!.key;
    expect(sourceKeys).not.toContain(copyKey);
  });

  it("pin 19: deleting a form with submissions needs enquiries.view as well; one without submissions does not", async () => {
    const { a, editor, both } = world;
    const scope = a.scopes[0] as Scope;
    const withSubmission = await publishForm(
      a.owner.accessToken,
      a.slug,
      await createForm(a.owner.accessToken, a.slug),
    );
    await seedSubmission(scope, withSubmission);

    const refused = await post(
      `${BASE}/delete`,
      { communitySlug: a.slug, formId: withSubmission.id },
      editor.accessToken,
    );
    expect(refused.status).toBe(403);
    expect(refused.text).toBe("");
    const still = await post(
      `${BASE}/get`,
      { communitySlug: a.slug, formId: withSubmission.id },
      a.owner.accessToken,
    );
    expect(formDetailJson.parse(json(still)).submissionCount).toBe(1);
    const denials = (await auditRows(a.orgId)).filter(
      (row) => row.action === "forms.permission.denied" && row.actor_id === editor.userId,
    );
    expect(denials.length).toBeGreaterThan(0);

    const empty = await createForm(a.owner.accessToken, a.slug);
    const editorDeletes = await post(
      `${BASE}/delete`,
      { communitySlug: a.slug, formId: empty.id },
      editor.accessToken,
    );
    expect(editorDeletes.status).toBe(200);
    expect(formsDeleteResponse.parse(json(editorDeletes))).toEqual({ submissionsDeleted: 0 });

    const allowed = await post(
      `${BASE}/delete`,
      { communitySlug: a.slug, formId: withSubmission.id },
      both.accessToken,
    );
    expect(allowed.status, allowed.text).toBe(200);
    expect(formsDeleteResponse.parse(json(allowed))).toEqual({ submissionsDeleted: 1 });
    // Hidden for 30 days, not removed (ADR 0056).
    const kept = await direct<{ n: string; hidden: boolean }[]>`
      select count(s.id)::text as n, bool_and(f.deleted_at is not null) as hidden
      from app.forms f join app.form_submissions s on s.form_id = f.id
      where f.id = ${withSubmission.id}::uuid
    `;
    expect(kept[0]).toEqual({ n: "1", hidden: true });
    const audit = (await auditRows(a.orgId)).filter((row) => row.action === "forms.form.deleted");
    expect(audit.some((row) => row.target_ids.includes(withSubmission.id))).toBe(true);
  });

  it("pin 8-audit: an audit append that fails rolls the write back and the answer is 500", async () => {
    const { a, manager } = world;
    const scope = a.scopes[0] as Scope;
    const form = await createForm(a.owner.accessToken, a.slug);
    const origin = "https://kept.example.org";
    const kept = await post(
      `${BASE}/origins/save`,
      { communitySlug: a.slug, origins: [origin] },
      manager.accessToken,
    );
    expect(kept.status, kept.text).toBe(200);
    const before = await formCount(scope);
    const fn = `forms_audit_fail_${a.tag.replace(/[^a-z0-9]/g, "")}`;
    await direct.unsafe(`
      create function public.${fn}() returns trigger language plpgsql as $$
      begin
        if new.org_id = '${a.orgId}'::uuid and new.action like 'forms.form.%' then
          raise exception 'synthetic audit failure';
        end if;
        return new;
      end $$
    `);
    await direct.unsafe(
      `create trigger ${fn} before insert on app.audit_events for each row execute function public.${fn}()`,
    );
    try {
      const attempts: [string, Record<string, unknown>][] = [
        ["create", bodyFor("create", a.slug, form)],
        ["save-draft", bodyFor("save-draft", a.slug, form)],
        ["publish", bodyFor("publish", a.slug, form)],
        ["set-status", bodyFor("set-status", a.slug, form)],
        ["duplicate", bodyFor("duplicate", a.slug, form)],
        ["delete", bodyFor("delete", a.slug, form)],
        ["origins/save", { communitySlug: a.slug, origins: ["https://lost.example.org"] }],
      ];
      for (const [route, body] of attempts) {
        const res = await post(`${BASE}/${route}`, body, manager.accessToken);
        expect(res.status, `${route}: ${res.text}`).toBe(500);
      }
      // The other community of the organisation has none installed yet.
      const install = await post(
        `${BASE}/install-ready-made`,
        { communitySlug: a.slug2 },
        a.owner.accessToken,
      );
      expect(install.status, install.text).toBe(500);
    } finally {
      await direct.unsafe(`drop trigger if exists ${fn} on app.audit_events`);
      await direct.unsafe(`drop function if exists public.${fn}()`);
    }
    expect(await formCount(scope)).toBe(before);
    expect(await formCount(a.scopes[1] as Scope)).toBe(0);
    const after = await post(
      `${BASE}/get`,
      { communitySlug: a.slug, formId: form.id },
      a.owner.accessToken,
    );
    const same = formDetailJson.parse(json(after));
    expect(same.rowVersion).toBe(form.rowVersion);
    expect(same.status).toBe("draft");
    expect(same.title).toBe(form.title);
    expect(same.published).toBeNull();
    const origins = await post(
      `${BASE}/origins/get`,
      { communitySlug: a.slug },
      manager.accessToken,
    );
    expect(formsOriginsResponse.parse(json(origins)).origins).toEqual([origin]);
  });

  it("install-ready-made creates contact and prayer-mass-request as inactive and is idempotent", async () => {
    const { b } = world;
    const first = await post(
      `${BASE}/install-ready-made`,
      { communitySlug: b.slug },
      b.owner.accessToken,
    );
    expect(first.status, first.text).toBe(200);
    expect(formsInstallReadyMadeResponse.parse(json(first)).created.sort()).toEqual([
      "contact",
      "prayer-mass-request",
    ]);
    const second = await post(
      `${BASE}/install-ready-made`,
      { communitySlug: b.slug },
      b.owner.accessToken,
    );
    expect(formsInstallReadyMadeResponse.parse(json(second)).created).toEqual([]);
    const list = formsListResponse.parse(
      json(await post(`${BASE}/list`, { communitySlug: b.slug }, b.owner.accessToken)),
    );
    const ready = list.forms.filter((row) => ["contact", "prayer-mass-request"].includes(row.slug));
    expect(ready.map((row) => row.status)).toEqual(["inactive", "inactive"]);
    expect(ready).toHaveLength(2);
  });

  it("pin 26: the list route leaves the system form out of rows and counts unless includeSystem is true", async () => {
    const { b } = world;
    const scope = b.scopes[0] as Scope;
    const system = await inScope(scope, (tx) =>
      ensureSystemFormIn(tx, scope, "event_rsvp", { now: CLOCK }),
    );
    await createForm(b.owner.accessToken, b.slug);
    const list = async (extra: Record<string, unknown>) => {
      const answer = await post(
        `${BASE}/list`,
        { communitySlug: b.slug, ...extra },
        b.owner.accessToken,
      );
      expect(answer.status, answer.text).toBe(200);
      return formsListResponse.parse(json(answer));
    };
    const plain = await list({});
    expect(plain.forms.some((row) => row.id === system.formId)).toBe(false);
    expect(plain.forms).toHaveLength(plain.stats.total);
    const explicitOff = await list({ includeSystem: false });
    expect(explicitOff.forms.some((row) => row.id === system.formId)).toBe(false);
    expect(explicitOff.stats).toEqual(plain.stats);

    const withSystem = await list({ includeSystem: true });
    const row = withSystem.forms.find((r) => r.id === system.formId);
    expect(row?.slug).toBe("system-event-rsvp");
    expect(withSystem.forms).toHaveLength(withSystem.stats.total);
    expect(withSystem.stats.total).toBe(plain.stats.total + 1);
    expect(withSystem.stats.inactiveAndDraft).toBe(plain.stats.inactiveAndDraft + 1);
    expect(withSystem.stats.active).toBe(plain.stats.active);
  });

  it("origins save keeps only exact https origins: an http address, a path or a wildcard is 400 and nothing changes", async () => {
    const { a } = world;
    const good = `https://${newId().slice(-8)}.example.org`;
    const saved = await post(
      `${BASE}/origins/save`,
      { communitySlug: a.slug, origins: [good] },
      a.owner.accessToken,
    );
    expect(saved.status, saved.text).toBe(200);
    expect(formsOriginsResponse.parse(json(saved)).origins).toEqual([good]);
    for (const bad of [
      "http://parish.example.org",
      "https://parish.example.org/path",
      "https://*.example.org",
      "parish.example.org",
    ]) {
      const refused = await post(
        `${BASE}/origins/save`,
        { communitySlug: a.slug, origins: [bad] },
        a.owner.accessToken,
      );
      expect(refused.status, bad).toBe(400);
    }
    const read = await post(`${BASE}/origins/get`, { communitySlug: a.slug }, a.owner.accessToken);
    expect(formsOriginsResponse.parse(json(read)).origins).toEqual([good]);
  });

  it("recipient candidates are only members of this community who hold enquiries.view, and a recipient who does not is refused", async () => {
    const { a, manager, viewer, both, none, editor } = world;
    const res = await post(
      `${BASE}/recipient-candidates`,
      { communitySlug: a.slug },
      manager.accessToken,
    );
    expect(res.status, res.text).toBe(200);
    const ids = formsRecipientCandidatesResponse
      .parse(json(res))
      .candidates.map((candidate) => candidate.userId);
    expect(ids).toContain(a.owner.userId);
    expect(ids).toContain(viewer.userId);
    expect(ids).toContain(both.userId);
    for (const out of [manager.userId, none.userId, editor.userId, world.b.owner.userId]) {
      expect(ids).not.toContain(out);
    }

    const refused = await post(
      `${BASE}/create`,
      {
        communitySlug: a.slug,
        title: unique("Recipients"),
        definition: definitionOf(),
        recipientUserIds: [none.userId],
      },
      a.owner.accessToken,
    );
    expect(refused.status).toBe(422);
    expect(json<{ error: string }>(refused).error).toBe("recipient_not_eligible");

    const form = await createForm(a.owner.accessToken, a.slug, {
      recipientUserIds: [viewer.userId, both.userId],
    });
    expect([...form.recipientUserIds].sort()).toEqual([viewer.userId, both.userId].sort());
    const rows = await direct<{ user_id: string }[]>`
      select user_id::text as user_id from app.form_recipients where form_id = ${form.id}::uuid
    `;
    expect(rows).toHaveLength(2);
  });

  it("recipient candidate names: a linked adult shows their name, a linked minor, an unlinked holder show Unknown, and only userId and name are returned", async () => {
    const { a } = world;
    const scope = a.scopes[0] as Scope;
    const adultHolder = await holder(a, "frm_cand_adult", ["enquiries.view"]);
    const minorHolder = await holder(a, "frm_cand_minor", ["enquiries.view"]);
    const unlinkedHolder = await holder(a, "frm_cand_none", ["enquiries.view"]);
    const adultPerson = await inScope(
      scope,
      async (tx) =>
        (
          await createPerson(tx, kms, KEY_ARN, {
            now: CLOCK,
            declaredAdult: true,
            householdId: null,
            dateOfBirth: null,
            givenName: "Given",
            familyName: "Family",
            email: `cand-adult-${a.tag}@example.org`,
            phone: "0491 570 101",
            actorUserId: a.owner.userId,
          })
        ).personId,
    );
    const minorPerson = await inScope(scope, async (tx) => {
      const household = await createHousehold(tx, kms, KEY_ARN, {
        now: CLOCK,
        label: "Candidate Test Household",
        actorUserId: a.owner.userId,
      });
      return (
        await createPerson(tx, kms, KEY_ARN, {
          now: CLOCK,
          declaredAdult: false,
          householdId: household.householdId,
          dateOfBirth: "2022-05-01",
          givenName: "Little",
          familyName: "Person",
          email: null,
          phone: null,
          actorUserId: a.owner.userId,
        })
      ).personId;
    });
    for (const [user, person] of [
      [adultHolder, adultPerson],
      [minorHolder, minorPerson],
    ] as const) {
      await direct`
        insert into app.user_links (id, org_id, community_id, user_id, person_id)
        values (${newId()}::uuid, ${scope.orgId}::uuid, ${scope.communityId}::uuid, ${user.userId}::uuid, ${person}::uuid)
      `;
    }

    const res = await post(
      `${BASE}/recipient-candidates`,
      { communitySlug: a.slug },
      world.manager.accessToken,
    );
    expect(res.status, res.text).toBe(200);
    const candidates = formsRecipientCandidatesResponse.parse(json(res)).candidates;
    const nameOf = (user: Session) => candidates.find((c) => c.userId === user.userId)?.name;
    expect(nameOf(adultHolder)).toBe("Given Family");
    expect(nameOf(minorHolder)).toBe("Unknown");
    expect(nameOf(unlinkedHolder)).toBe("Unknown");
    for (const raw of (JSON.parse(res.text) as { candidates: object[] }).candidates) {
      expect(Object.keys(raw).sort()).toEqual(["name", "userId"]);
    }
    for (const leaked of [
      "example.org",
      "0491 570",
      adultPerson,
      minorPerson,
      "Little",
      "Person",
    ]) {
      expect(res.text).not.toContain(leaked);
    }
  });

  it("every write writes one ids-only audit row, and no answer carries a stored personal value", async () => {
    const { a } = world;
    const before = (await auditRows(a.orgId)).length;
    const title = `Audit ${newId().slice(-6)}`;
    const created = await createForm(a.owner.accessToken, a.slug, { title });
    await publishForm(a.owner.accessToken, a.slug, created);
    const rows = (await auditRows(a.orgId)).slice(before);
    expect(rows.map((row) => row.action)).toEqual(["forms.form.created", "forms.form.published"]);
    for (const row of rows) {
      expect(row.target_ids).toEqual([created.id]);
      expect(JSON.stringify(row)).not.toContain(title);
    }
  });

  // ---- isolation ------------------------------------------------------------------------------

  it("a form is invisible to another community of the same organisation and to another organisation", async () => {
    const { a, b } = world;
    const mine = await createForm(a.owner.accessToken, a.slug, { title: "Isolation form" });
    const sameSlugElsewhere = await createForm(a.owner.accessToken, a.slug2, {
      title: "Isolation form",
    });
    const otherOrg = await createForm(b.owner.accessToken, b.slug, { title: "Isolation form" });
    expect(sameSlugElsewhere.slug).toBe(mine.slug);
    expect(otherOrg.slug).toBe(mine.slug);

    for (const [token, slug] of [
      [a.owner.accessToken, a.slug2],
      [b.owner.accessToken, b.slug],
    ] as const) {
      for (const route of ["get", "duplicate", "delete"] as const) {
        const res = await post(`${BASE}/${route}`, { communitySlug: slug, formId: mine.id }, token);
        expect(res.status, `${slug} ${route}`).toBe(404);
      }
      const publish = await post(
        `${BASE}/publish`,
        { communitySlug: slug, formId: mine.id, expectedRowVersion: mine.rowVersion },
        token,
      );
      expect(publish.status).toBe(404);
    }
    const stillThere = await post(
      `${BASE}/get`,
      { communitySlug: a.slug, formId: mine.id },
      a.owner.accessToken,
    );
    expect(stillThere.status).toBe(200);

    const listed = formsListResponse.parse(
      json(await post(`${BASE}/list`, { communitySlug: a.slug2 }, a.owner.accessToken)),
    );
    expect(listed.forms.map((row) => row.id)).not.toContain(mine.id);
    expect(listed.forms.map((row) => row.id)).toContain(sameSlugElsewhere.id);
  });

  it("a caller who holds forms.manage in one organisation is refused in another", async () => {
    const { a, b } = world;
    const res = await post(`${BASE}/list`, { communitySlug: b.slug }, a.owner.accessToken);
    expect(res.status).toBe(403);
    expect(res.text).toBe("");
  });

  it("answers carry no-store and the log lines hold the path, status and request id only", async () => {
    const { a } = world;
    const res = await post(`${BASE}/list`, { communitySlug: a.slug }, a.owner.accessToken);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const lines = capturedLogs.filter(
      (entry) => (entry as { message?: string }).message === "request",
    ) as { fields: Record<string, unknown> }[];
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(Object.keys(line.fields).sort()).toEqual(["path", "requestId", "status"]);
    }
  });
});
