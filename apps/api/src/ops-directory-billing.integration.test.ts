import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { linkSubscription, setMode, type StripeBilling } from "@community-hub/billing";
import { createLocalKmsPort } from "@community-hub/crypto/testing";
import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextDirectSql,
  createPlaintextIdentitySql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { findOrCreateUserByEmail, type OtpMail } from "@community-hub/identity";
import { withRequest } from "@community-hub/kernel";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createSession } from "../../../modules/core/identity/infrastructure/session.js";
import type { Role } from "./checkout.js";
import type { GateRoute } from "./gate.js";
import { opsRoutes, type OpsDeps } from "./ops-routes.js";

// The directory read carries billing fields only for a role that holds ops.billing.view.

const KEY_ARN = [
  "arn",
  "aws",
  "kms",
  "ap-southeast-2",
  ["12", "34", "56", "78", "90", "12"].join(""),
  `key/mrk-${"ab".repeat(16)}`,
].join(":");
const OPS_HOSTNAME = "ops.au.example.test";
const COOKIE = "__Host-ops_at";
const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

type Runtime = {
  productOnlyUrl: string;
  passwords: { identity: string; platform: string };
};

function loadRuntime(): Runtime {
  return JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
}

function roleUrl(runtime: Runtime, role: "identity" | "platform"): string {
  const password = encodeURIComponent(runtime.passwords[role]);
  return `postgres://${role}:${password}@127.0.0.1:5432/hub_product_only`;
}

class MemoryOtpMail implements OtpMail {
  send(): Promise<void> {
    return Promise.resolve();
  }
}

describe("the ops directory read, billing fields by permission", () => {
  const now = new Date("2026-12-08T12:00:00Z");
  let identity: ReturnType<typeof createPlaintextIdentitySql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let kms: ReturnType<typeof createLocalKmsPort>;
  let routes: GateRoute[];
  const userIds: string[] = [];
  const orgIds: string[] = [];
  const tag = newId().replaceAll("-", "").slice(-8);
  let paying: string;
  let unset: string;

  const checkout = async <T>(role: Role, run: (sql: never) => Promise<T>): Promise<T> => {
    if (role === "identity") {
      return run(identity as never);
    }
    if (role === "platform") {
      return run(platform as never);
    }
    throw new Error("the directory read uses no app checkout");
  };

  async function operatorWith(label: string, roleKey: string): Promise<string> {
    const email = `${label}-${newId().slice(-8)}@ops.example.test`;
    const { userId } = await findOrCreateUserByEmail(identity, kms, KEY_ARN, { email });
    userIds.push(userId);
    const hour = 3_600_000;
    await direct`
      insert into identity.operator_grants (
        id, user_id, role_key, enrolment_code_hash, granted_at,
        enrolment_expires_at, activated_at, revoked_at
      ) values (
        ${newId()}, ${userId}, ${roleKey}, ${Buffer.from(newId())},
        ${new Date(now.getTime() - 2 * hour)}, ${new Date(now.getTime() - hour)},
        ${new Date(now.getTime() - hour)}, ${null}
      )
    `;
    const session = await createSession(identity, kms, KEY_ARN, {
      userId,
      now,
      kind: "operator",
      absoluteExpiresAt: new Date(now.getTime() + 8 * hour),
    });
    return session.accessToken;
  }

  async function readDirectory(token: string): Promise<{
    status: number;
    text: string;
    orgs: Record<string, unknown>[];
  }> {
    const route = routes.find((r) => r.method === "GET" && r.pattern === "/v1/ops/directory");
    if (route === undefined) {
      throw new Error("route is not registered");
    }
    const request = new Request("http://127.0.0.1/v1/ops/directory", {
      method: "GET",
      headers: new Headers({
        "x-community-hub-hostname": OPS_HOSTNAME,
        cookie: `${COOKIE}=${token}`,
      }),
    });
    const response = await withRequest({ requestId: newId() }, () =>
      Promise.resolve(route.handle(request, { billing: route.billing, pattern: route.pattern })),
    );
    const text = await response.text();
    const body =
      text === "" ? {} : (JSON.parse(text) as { organisations?: Record<string, unknown>[] });
    return { status: response.status, text, orgs: body.organisations ?? [] };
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
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    kms = createLocalKmsPort();
    await identity`delete from identity.identity_keys`;
    const deps: OpsDeps = {
      checkout,
      appCheckout: checkout,
      stripe: {} as unknown as StripeBilling,
      kms,
      keyArn: KEY_ARN,
      mail: new MemoryOtpMail(),
      now: () => now,
      opsHostname: OPS_HOSTNAME,
      log: () => undefined,
      adminOrigin: "https://admin.au.example.test",
    };
    routes = opsRoutes(deps);

    paying = newId();
    unset = newId();
    for (const [id, label] of [
      [paying, "paying"],
      [unset, "unset"],
    ] as const) {
      // Sorts first: the directory returns the first 500 slugs, and other suites leave many organisations.
      orgIds.push(id);
      await platform`
        insert into platform.organisations (id, slug, region, kind)
        values (${id}::uuid, ${`0-odb-${label}-${tag}`}, 'au', 'explicit')
      `;
    }
    await setMode(platform, paying, "self_serve");
    await linkSubscription(platform, paying, `cus_${tag}`, `sub_${tag}`, "active");
    await platform`
      update platform.billing_accounts
      set plan_lookup_key = 'starter_monthly', quantity = 2
      where organisation_id = ${paying}::uuid
    `;
  });

  afterAll(async () => {
    await direct.unsafe(
      "delete from platform.billing_accounts where organisation_id = any($1::uuid[])",
      [orgIds],
    );
    await direct.unsafe("delete from platform.organisations where id = any($1::uuid[])", [orgIds]);
    await direct.unsafe("delete from identity.sessions where user_id = any($1::uuid[])", [userIds]);
    await direct.unsafe("delete from identity.operator_grants where user_id = any($1::uuid[])", [
      userIds,
    ]);
    await identity.end({ timeout: 1 });
    await platform.end({ timeout: 1 });
    await direct.end({ timeout: 1 });
  });

  it("gives a platform admin and platform support the billing fields, null for an org with no account", async () => {
    for (const role of ["platform_admin", "platform_support"]) {
      const answer = await readDirectory(await operatorWith(`odb-${role}`, role));
      expect(answer.status).toBe(200);
      const mine = answer.orgs.find((o) => o.id === paying);
      const other = answer.orgs.find((o) => o.id === unset);
      expect(mine?.billing).toEqual({ state: "ok", planLookupKey: "starter_monthly", quantity: 2 });
      expect(other).toBeDefined();
      expect(other?.billing).toBeNull();
      expect(typeof mine?.createdAt).toBe("string");
    }
  });

  it("gives platform security the created date and no billing key at all", async () => {
    const answer = await readDirectory(await operatorWith("odb-security", "platform_security"));
    expect(answer.status).toBe(200);
    expect(answer.orgs.length).toBeGreaterThan(0);
    for (const org of answer.orgs) {
      expect("billing" in org).toBe(false);
      expect("createdAt" in org).toBe(true);
    }
    expect(answer.text).not.toContain("starter_monthly");
    expect(answer.text).not.toContain('"billing"');
  });
});
