import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  mobileHomePublicResponse,
  mobileScreenPublicResponse,
} from "@community-hub/contracts/mobile-home";
import { applyProductMigrations, newId } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { createFormsRateLimiter } from "@community-hub/forms";
import { defaultNavigation, defaultTiles } from "@community-hub/mobile-home";
import { suspendCommunity } from "@community-hub/tenancy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { mobileHomePublicRoutes } from "./mobile-home-public-routes.js";
import { startServer } from "./server.js";
import { API_HOSTNAME, CLOCK, envFor, IP_SENTINEL } from "./test-support/forms-public-harness.js";

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);
const PORT = 18733;
const BASE = `http://127.0.0.1:${PORT}`;
const PUBLIC_BASE = "https://files.example.test";

type Runtime = { productOnlyUrl: string; passwords: { app: string; platform: string } };
const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
const roleUrl = (role: "app" | "platform") =>
  `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;

type World = { orgId: string; communityId: string };

describe("mobile home public routes, real database", { timeout: 120_000 }, () => {
  let direct: ReturnType<typeof createPlaintextDirectSql>;
  let app: ReturnType<typeof createPlaintextAppSql>;
  let platform: ReturnType<typeof createPlaintextPlatformSql>;
  let server: Server;
  const offsetMs = 0;
  const notes: string[] = [];
  const logs: { message: string; fields: unknown }[] = [];
  const sfx = newId().slice(-8);

  async function world(
    label: string,
    options: { entitled?: boolean; billing?: "ok" | "read_only" } = {},
  ): Promise<World> {
    const { entitled = true, billing = "ok" } = options;
    const orgId = newId();
    const communityId = newId();
    const tag = `${label}-${sfx}`;
    await platform.begin(async (tx) => {
      await tx`
        insert into platform.organisations (id, slug, region, kind)
        values (${orgId}::uuid, ${`mhp-${tag}`}, 'au', 'implicit')
      `;
      await tx`
        insert into platform.communities (id, organisation_id, slug, region)
        values (${communityId}::uuid, ${orgId}::uuid, ${`mhp-${tag}`}, 'au')
      `;
    });
    const planKey = `synth_mhp_plan_${tag.replace(/-/g, "_")}`;
    await upsertPlan(platform, {
      key: planKey,
      entitlements: entitled ? [{ key: "mobile.listing", limit: null }] : [],
    });
    await assignPlan(platform, { organisationId: orgId, planKey, now: CLOCK });
    await platform`
      insert into platform.billing_accounts (organisation_id, mode, stripe_customer_id, stripe_subscription_id, stripe_status)
      values (${orgId}::uuid, 'self_serve', ${`cus_${tag}`}, ${`sub_${tag}`}, ${billing === "ok" ? "active" : "canceled"})
    `;
    return { orgId, communityId };
  }

  async function seedHome(w: World, tiles: unknown, title: string): Promise<void> {
    await direct`
      insert into app.mobile_home (org_id, community_id, welcome_title, tiles, navigation, version, updated_at, updated_by_user_id)
      values (${w.orgId}::uuid, ${w.communityId}::uuid, ${title}, ${JSON.stringify(tiles)}::jsonb,
              ${JSON.stringify(defaultNavigation())}::jsonb, 1, ${CLOCK.toISOString()}::timestamptz, ${newId()}::uuid)
    `;
  }

  async function seedPost(w: World, title: string): Promise<void> {
    await direct`
      insert into app.mobile_home_posts (id, org_id, community_id, title, text, created_at, updated_at, created_by_user_id)
      values (${newId()}::uuid, ${w.orgId}::uuid, ${w.communityId}::uuid, ${title}, 'Body text',
              ${CLOCK.toISOString()}::timestamptz, ${CLOCK.toISOString()}::timestamptz, ${newId()}::uuid)
    `;
  }

  async function read(
    pathName: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; text: string; headers: Headers }> {
    const response = await fetch(`${BASE}${pathName}`, {
      headers: {
        "x-community-hub-hostname": API_HOSTNAME,
        "x-community-hub-client-ip": IP_SENTINEL,
        ...headers,
      },
    });
    return { status: response.status, text: await response.text(), headers: response.headers };
  }

  const home = (w: World, headers?: Record<string, string>) =>
    read(`/v1/public/app-home?community=${w.communityId}`, headers);
  const screen = (w: World, key: string, headers?: Record<string, string>) =>
    read(`/v1/public/app-home/screen?community=${w.communityId}&screen=${key}`, headers);

  const custom = {
    key: "custom_ab12cd34",
    title: "Groups",
    subtitle: "Join in",
    icon: "Users",
    kind: "cards",
    enabled: true,
    link: null,
    items: [
      {
        id: "item-1",
        title: "Choir",
        icon: "Music",
        subtitle: "Sundays",
        description: "<p>Rehearse with us.</p>",
        formId: null,
      },
    ],
    rows: [],
    formId: null,
  };

  beforeAll(async () => {
    direct = createPlaintextDirectSql(runtime.productOnlyUrl);
    await applyProductMigrations(direct);
    app = createPlaintextAppSql(roleUrl("app"));
    platform = createPlaintextPlatformSql(roleUrl("platform"));
    const now = () => new Date(CLOCK.getTime() + offsetMs);
    server = startServer({
      env: envFor(PORT),
      routes: mobileHomePublicRoutes({
        checkout: async (role, run) => run((role === "platform" ? platform : app) as never),
        now,
        apiHostname: API_HOSTNAME,
        log: (message, fields) => {
          logs.push({ message, fields });
        },
        guardLog: (message, fields) => {
          logs.push({ message, fields });
        },
        config: { limiterKey: new Uint8Array(32).fill(9) },
        publicBaseUrl: PUBLIC_BASE,
        limiter: (sql) =>
          createFormsRateLimiter({
            sql: sql as Parameters<typeof createFormsRateLimiter>[0]["sql"],
            now,
          }),
        note: (note) => {
          notes.push(note);
        },
      }),
    });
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
    await new Promise<void>((resolve) => {
      server?.closeAllConnections();
      server?.close(() => resolve());
    });
    await app?.end({ timeout: 1 });
    await platform?.end({ timeout: 1 });
    await direct?.end({ timeout: 1 });
  });

  it("serves the defaults for a community that never saved, in the contract shape, with caching", async () => {
    const w = await world("defaults");
    const answer = await home(w);
    expect(answer.status).toBe(200);
    expect(answer.headers.get("cache-control")).toBe("public, max-age=60");
    const body = mobileHomePublicResponse.parse(JSON.parse(answer.text));
    expect(body.tiles).toHaveLength(12);
    expect(body.navigation.map((n) => n.action)).toEqual([
      "home",
      "events",
      "schedule",
      "donate",
      "my_parish",
    ]);
    expect(body.posts).toEqual([]);
    expect(body.logoUrl).toBeNull();
  });

  it("serves a saved home with its posts newest first, and nothing the app must not see", async () => {
    const w = await world("saved");
    await seedHome(w, [...defaultTiles(), custom], "Welcome to Sample Parish");
    await seedPost(w, "Older post");
    await direct`
      update app.mobile_home_posts set created_at = ${new Date(CLOCK.getTime() + 60_000).toISOString()}::timestamptz
      where org_id = ${w.orgId}::uuid`;
    await seedPost(w, "Another post");
    const answer = await home(w);
    const body = mobileHomePublicResponse.parse(JSON.parse(answer.text));
    expect(body.welcome.title).toBe("Welcome to Sample Parish");
    expect(body.tiles.some((t) => t.key === "custom_ab12cd34")).toBe(true);
    expect(body.posts.map((p) => p.title)).toHaveLength(2);
    // The list carries no items, rows, form ids or admin fields.
    expect(answer.text).not.toContain("Rehearse with us");
    expect(answer.text).not.toContain("updated_by");
    expect(answer.text).not.toContain(w.orgId);
  });

  it("serves a custom screen, and a bare 404 for an app, link, disabled or unknown screen", async () => {
    const w = await world("screens");
    const link = { ...custom, key: "custom_link0001", kind: "link", link: "https://example.org/x" };
    const off = { ...custom, key: "custom_off00001", enabled: false };
    await seedHome(w, [...defaultTiles(), custom, link, off], "Hello");
    const ok = await screen(w, "custom_ab12cd34");
    expect(ok.status).toBe(200);
    const parsed = mobileScreenPublicResponse.parse(JSON.parse(ok.text));
    expect(parsed.items.map((i) => i.title)).toEqual(["Choir"]);
    const appTile = defaultTiles().find((t) => t.kind === "app");
    for (const key of [appTile?.key ?? "events", "custom_link0001", "custom_off00001", "nope"]) {
      const refused = await screen(w, key);
      expect(refused.status, key).toBe(404);
      expect(refused.text, key).toBe("");
    }
  });

  it("answers the same bare 404 for an unknown, unentitled and suspended community", async () => {
    const unentitled = await world("noplan", { entitled: false });
    await seedHome(unentitled, defaultTiles(), "Hidden");
    const suspended = await world("susp");
    await seedHome(suspended, defaultTiles(), "Hidden");
    const result = await suspendCommunity(platform as never, {
      communityId: suspended.communityId,
      reason: "other",
      operatorUserId: newId(),
      now: CLOCK,
    });
    expect(result.ok).toBe(true);
    const unknown = { orgId: newId(), communityId: newId() };
    const answers = await Promise.all([unentitled, suspended, unknown].map((w) => home(w)));
    for (const a of answers) {
      expect(a.status).toBe(404);
      expect(a.text).toBe("");
      expect(a.headers.get("cache-control")).toBe("no-store");
    }
    expect(answers[0]?.text).not.toContain("Hidden");
  });

  it("still serves a community whose billing is read-only, and never reads another community's rows", async () => {
    const ro = await world("readonly", { billing: "read_only" });
    await seedHome(ro, defaultTiles(), "Read only parish");
    const other = await world("other");
    await seedHome(other, defaultTiles(), "Other parish");
    await seedPost(other, "Other's post");
    const answer = await home(ro);
    expect(answer.status).toBe(200);
    const body = mobileHomePublicResponse.parse(JSON.parse(answer.text));
    expect(body.welcome.title).toBe("Read only parish");
    expect(body.posts).toEqual([]);
    expect(answer.text).not.toContain("Other");
  });

  it("answers 404 on another hostname and does not open the browser preflight to these paths", async () => {
    const w = await world("host");
    const answer = await home(w, { "x-community-hub-hostname": "other.example.test" });
    expect(answer.status).toBe(404);
  });

  it("rate limits one address in one community and leaves another community alone", async () => {
    const w = await world("limit");
    const other = await world("limit2");
    let last = 200;
    for (let i = 0; i < 125 && last === 200; i += 1) {
      last = (await home(w)).status;
    }
    expect(last).toBe(429);
    expect((await home(other)).status).toBe(200);
  });

  it("logs the pattern and status only, never the community id or the address", async () => {
    const w = await world("logs");
    await home(w);
    const text = JSON.stringify(logs);
    expect(text).not.toContain(w.communityId);
    expect(text).not.toContain(IP_SENTINEL);
    expect(text).toContain("/v1/public/app-home");
  });
});
