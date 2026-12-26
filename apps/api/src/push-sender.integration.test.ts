import { readFileSync } from "node:fs";
import { connect, createServer, type Http2Server, type IncomingHttpHeaders } from "node:http2";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyProductMigrations, newId, withAppTransaction } from "@community-hub/db";
import {
  createPlaintextAppSql,
  createPlaintextDirectSql,
  createPlaintextPlatformSql,
} from "@community-hub/db/plaintext";
import { assignPlan, upsertPlan } from "@community-hub/entitlements";
import { withRequest } from "@community-hub/kernel";
import { createImplicitOrganisation } from "@community-hub/tenancy";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Checkout } from "./checkout.js";
import { createItemAnnouncer } from "./item-announcer.js";
import { createApiPushSender } from "./push-sender.js";
import { createPushSettings, readPushKeys, type PushKeys } from "./push/push-settings.js";
import { testKeys } from "./testing.js";

// The push sender as the service builds it: the plan, the app registry, the public lists, the Site
// Title and the adapters are real. Apple is a server of the test's own, Google a stand-in function,
// and every phone and name is synthetic.

type Runtime = {
  productOnlyUrl: string;
  passwords: { app: string; platform: string };
};

const RUNTIME = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../packages/db/test/.runtime.json",
);

const made = testKeys();
const keys: PushKeys = (() => {
  const read = readPushKeys(made.json);
  if (read.state !== "ok") {
    throw new Error("test keys did not read");
  }
  return read.keys;
})();

const actorUserId = newId();

let direct: ReturnType<typeof createPlaintextDirectSql>;
let platform: ReturnType<typeof createPlaintextPlatformSql>;
let appSql: ReturnType<typeof createPlaintextAppSql>;
let apple: Http2Server;
let appleUrl: string;
let appleSeen: IncomingHttpHeaders[] = [];
let appleAnswer: (token: string) => { status: number; body?: unknown } = () => ({ status: 200 });
const planKey = `push_${newId().replaceAll("-", "").slice(-10)}`;

const checkout: Checkout<unknown> = async (role, run) => run(role === "app" ? appSql : platform);

beforeAll(async () => {
  const runtime = JSON.parse(readFileSync(RUNTIME, "utf8")) as Runtime;
  const url = (role: "app" | "platform") =>
    `postgres://${role}:${encodeURIComponent(runtime.passwords[role])}@127.0.0.1:5432/hub_product_only`;
  direct = createPlaintextDirectSql(runtime.productOnlyUrl);
  await applyProductMigrations(direct);
  platform = createPlaintextPlatformSql(url("platform"));
  appSql = createPlaintextAppSql(url("app"));
  await upsertPlan(platform, {
    key: planKey,
    entitlements: ["communications.push", "module.engagement", "mobile.listing"].map((key) => ({
      key,
      limit: null,
    })),
  });
  apple = createServer();
  apple.on("session", (session) => session.on("error", () => {}));
  apple.on("stream", (stream, headers) => {
    appleSeen.push(headers);
    stream.on("error", () => {});
    stream.resume();
    stream.on("end", () => {
      const token = String(headers[":path"]).split("/").at(-1)!;
      const answer = appleAnswer(token);
      stream.respond({ ":status": answer.status });
      stream.end(answer.body === undefined ? undefined : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => apple.listen(0, "127.0.0.1", resolve));
  appleUrl = `http://127.0.0.1:${String((apple.address() as AddressInfo).port)}`;
}, 120_000);

afterAll(async () => {
  apple?.close();
  await Promise.all([platform?.end(), appSql?.end(), direct?.end()]);
});

beforeEach(async () => {
  appleSeen = [];
  appleAnswer = () => ({ status: 200 });
  // A claim reaches every community, so nothing left by another test may still be due.
  await direct`
    update app.broadcasts set status = 'stopped' where status in ('scheduled', 'sending')
  `;
  // Each test's app is the only one the keys reach.
  await direct`update platform.mobile_apps set push_app_id = null`;
});

async function world(
  options: { plan?: boolean; pushAppId?: string | null; listed?: boolean } = {},
) {
  const slug = `push-${newId().replaceAll("-", "").slice(-12)}`;
  const created = await createImplicitOrganisation(platform, {
    organisationSlug: slug,
    communitySlug: slug,
  });
  const scope = { orgId: created.organisationId, communityId: created.communityId };
  if (options.plan !== false) {
    await assignPlan(platform, {
      organisationId: scope.orgId,
      planKey,
      now: new Date(Date.now() - 3_600_000),
    });
  }
  const appId = newId();
  const appKey = `${slug}-app`;
  const pushAppId = options.pushAppId === undefined ? "synthetic-project" : options.pushAppId;
  await direct`
    insert into platform.mobile_apps
      (id, key, aliases, name, mode, region, community_types, vertical, bundle_ids, push_app_id,
       min_supported_version, version, created_at, updated_at)
    values (${appId}, ${appKey}, '{}', 'Synthetic App', 'directory', 'au', '{church}',
      'faith-church', '{"ios":"org.example.synthetic"}'::jsonb, ${pushAppId}, '1.0.0', 1, now(),
      now())
  `;
  if (options.listed !== false) {
    await direct`
      insert into platform.app_listings
        (id, app_id, community_id, status, featured, sort_order, suburb, state, postcode,
         street_address, latitude, longitude, verified, version, created_at, updated_at)
      values (${newId()}, ${appId}, ${scope.communityId}, 'live', false, 0, 'Synthetic Hill', 'NSW',
        '2000', null, -33.87, 151.21, false, 1, now(), now())
    `;
  }
  await direct`
    insert into app.community_profiles
      (org_id, community_id, site_title, mailing_address, general_email, time_zone, version,
       updated_at, updated_by_user_id)
    values (${scope.orgId}, ${scope.communityId}, 'Synthetic Parish', 'PO Box 1',
      'office@parish.example.test', 'Australia/Sydney', 1, now(), ${actorUserId})
  `;
  return { scope, slug, appId, appKey };
}

type World = Awaited<ReturnType<typeof world>>;

async function phones(w: World, count: number, platformOf: "ios" | "android" = "ios") {
  const tokens: string[] = [];
  for (let n = 0; n < count; n += 1) {
    const token = `synthetic-token-${newId()}`;
    tokens.push(token);
    await direct`
      insert into app.push_devices
        (org_id, community_id, id, app_key, platform, token, opted_in_at, last_seen_at)
      values (${w.scope.orgId}, ${w.scope.communityId}, ${newId()}, ${w.appKey}, ${platformOf},
        ${token}, now(), now())
    `;
  }
  return tokens;
}

async function bulletin(
  w: World,
  over: { status?: string; kind?: string; publicKey?: string | null } = {},
) {
  const id = newId();
  const status = over.status ?? "published";
  const kind = over.kind ?? "text";
  await direct`
    insert into app.bulletins
      (org_id, community_id, id, title, kind, body_html, status, publish_date, publish_at,
       published_at, public_object_key, author_user_id, created_at, updated_at)
    values (${w.scope.orgId}, ${w.scope.communityId}, ${id}, 'Synthetic Bulletin', ${kind},
      ${kind === "text" ? "<p>Synthetic</p>" : null}, ${status}, current_date,
      ${status === "scheduled" ? new Date(Date.now() - 60_000).toISOString() : null}::timestamptz,
      ${status === "published" ? new Date().toISOString() : null}::timestamptz,
      ${over.publicKey ?? null}, ${actorUserId}, now(), now())
  `;
  return id;
}

const settingsFor = () => createPushSettings({ keys, checkout });

// Queues the item's notification as staff saving it would.
async function announce(w: World, itemId: string) {
  const announcer = createItemAnnouncer({ pushReady: settingsFor().canSend });
  const now = new Date(Date.now() - 1000);
  await withRequest({ requestId: newId() }, () =>
    withAppTransaction(appSql, w.scope, (tx) =>
      announcer.changed(tx, w.scope, {
        type: "bulletin",
        id: itemId,
        wasLive: false,
        liveAt: now,
        wasDueAt: null,
        over: false,
        actorUserId,
        now,
        request: {
          setting: { email: false, push: { on: true, audience: "everyone", ids: [] } },
          confirmed: false,
          pushConfirmed: true,
          actorKind: "user",
        },
      }),
    ),
  );
  const rows = await direct<{ id: string }[]>`
    select id::text as id from app.broadcasts where item_id = ${itemId} and channel = 'push'
  `;
  return rows[0]?.id ?? null;
}

async function message(id: string) {
  const [row] = await direct<{ status: string; stop_reason: string | null }[]>`
    select status, stop_reason from app.broadcasts where id = ${id}
  `;
  return row;
}

interface Posted {
  url: string;
  body: string;
}

function sender(
  google: (message: { token: string }) => Response = () => new Response("{}"),
  keyRefused: (platform: string) => void = () => {},
  zone: { communityHostZone: string | undefined } = { communityHostZone: "example.test" },
) {
  const posted: Posted[] = [];
  const api = createApiPushSender({
    checkout,
    keys,
    settings: settingsFor(),
    now: () => new Date(),
    communityHostZone: zone.communityHostZone,
    events: { rsvpPersonIds: async () => [], eventExists: async () => false },
    keyRefused,
    transport: {
      appleConnect: () => connect(appleUrl),
      googleFetch: (async (url: string, init: RequestInit) => {
        if (url.endsWith("/token")) {
          return new Response(JSON.stringify({ access_token: "synthetic-access" }));
        }
        posted.push({ url, body: init.body as string });
        return google((JSON.parse(init.body as string) as { message: { token: string } }).message);
      }) as typeof fetch,
    },
  });
  return { api, posted };
}

describe("the service's push sender", () => {
  it("sends both platforms the community's name, the item's title and the app's address", async () => {
    const w = await world();
    await phones(w, 1, "ios");
    await phones(w, 1, "android");
    const item = await bulletin(w);
    const id = (await announce(w, item))!;
    const { api, posted } = sender();
    await api.pass();
    api.close();

    expect(appleSeen).toHaveLength(1);
    expect(appleSeen[0]).toMatchObject({
      "apns-topic": "org.example.synthetic",
      "apns-collapse-id": id,
    });
    expect(JSON.parse(posted[0]!.body)).toMatchObject({
      message: {
        notification: { title: "Synthetic Parish", body: "New bulletin: Synthetic Bulletin" },
        data: { site_url: `https://${w.slug}.example.test`, type: "bulletin", id: item },
      },
    });
    expect(await message(id)).toEqual({ status: "sent", stop_reason: null });
  });

  it("sends nothing when the service has no community zone", async () => {
    const w = await world();
    await phones(w, 1, "android");
    const id = (await announce(w, await bulletin(w)))!;
    const { api, posted } = sender(undefined, undefined, { communityHostZone: undefined });
    await api.pass();
    api.close();

    expect(posted).toEqual([]);
    expect(appleSeen).toEqual([]);
    expect((await message(id))?.status).not.toBe("sent");
  });

  it("never sends a published PDF that has no public copy", async () => {
    const w = await world();
    await phones(w, 1);
    const id = (await announce(w, await bulletin(w, { kind: "pdf", publicKey: null })))!;
    const { api } = sender();
    await api.pass();
    api.close();
    expect(appleSeen).toEqual([]);
    expect(await message(id)).toEqual({ status: "stopped", stop_reason: "withdrawn" });
  });

  it("waits for a bulletin that is due and not published yet", async () => {
    const w = await world();
    await phones(w, 1);
    const item = await bulletin(w);
    const id = (await announce(w, item))!;
    await direct`
      update app.bulletins
      set status = 'scheduled', publish_at = now() - interval '1 minute', published_at = null
      where id = ${item}
    `;
    const { api } = sender();
    await api.pass();
    api.close();
    expect(appleSeen).toEqual([]);
    expect(await message(id)).toEqual({ status: "scheduled", stop_reason: null });
  });

  it("stops for a plan without push", async () => {
    const w = await world({ plan: false });
    await phones(w, 1);
    const id = (await announce(w, await bulletin(w)))!;
    const { api } = sender();
    await api.pass();
    api.close();
    expect(appleSeen).toEqual([]);
    expect(await message(id)).toEqual({ status: "stopped", stop_reason: "no_plan" });
  });

  it("stops the next batch when the app id is cleared part way", async () => {
    const w = await world();
    await phones(w, 101);
    const id = (await announce(w, await bulletin(w)))!;
    const { api } = sender();
    await api.pass();
    await direct`update platform.mobile_apps set push_app_id = null where id = ${w.appId}`;
    await direct`update app.broadcasts set next_attempt_at = now() where id = ${id}`;
    await api.pass();
    api.close();
    expect(appleSeen).toHaveLength(100);
    expect(await message(id)).toEqual({ status: "sending", stop_reason: null });
  }, 60_000);

  it("queues nothing for a community no app with these keys lists", async () => {
    for (const options of [{ pushAppId: "another-project" }, { listed: false }]) {
      const w = await world(options);
      expect(await settingsFor().canSend(w.scope)).toBe(false);
      expect(await announce(w, await bulletin(w))).toBeNull();
    }
    const ready = await world();
    expect(await settingsFor().canSend(ready.scope)).toBe(true);
    expect(settingsFor().readyForApp("synthetic-project")).toBe(true);
    expect(settingsFor().readyForApp("another-project")).toBe(false);
    expect(settingsFor().readyForApp(null)).toBe(false);
    const off = createPushSettings({ keys: null, checkout });
    expect(await off.canSend(ready.scope)).toBe(false);
    expect(off.readyForApp(null)).toBe(false);
  });

  it("writes no token, title, app id or key anywhere, whatever the answer", async () => {
    const written: string[] = [];
    const keep = (...args: unknown[]) => {
      written.push(args.map((arg) => String(arg instanceof Error ? arg.stack : arg)).join(" "));
      return true;
    };
    const spies = [
      ...(["log", "info", "warn", "error", "debug", "trace"] as const).map((name) =>
        vi.spyOn(console, name).mockImplementation(keep),
      ),
      vi.spyOn(process.stdout, "write").mockImplementation(keep),
      vi.spyOn(process.stderr, "write").mockImplementation(keep),
    ];
    const secrets: string[] = [];
    try {
      const w = await world();
      const answers = [200, 410, 400, 403, 429, 500, 418];
      const ios = await phones(w, answers.length, "ios");
      const androids = await phones(w, answers.length, "android");
      secrets.push(...ios, ...androids, "Synthetic Bulletin", "synthetic-project", w.appKey);
      secrets.push(made.value.apple.private_key, made.value.google.private_key, "synthetic-access");
      // Each answer repeats the token.
      appleAnswer = (token) => ({
        status: answers[ios.indexOf(token)]!,
        body: { reason: token },
      });
      await announce(w, await bulletin(w));
      const refused: string[] = [];
      const { api } = sender(
        (asked) =>
          new Response(JSON.stringify({ error: { status: asked.token, message: asked.token } }), {
            status: answers[androids.indexOf(asked.token)]!,
          }),
        (platformName) => refused.push(platformName),
      );
      await api.pass().catch(keep);
      api.close();
      expect(refused.sort()).toEqual(["android", "ios"]);
    } finally {
      for (const spy of spies) {
        spy.mockRestore();
      }
    }
    const all = written.join("\n");
    for (const secret of secrets) {
      expect(all.includes(secret)).toBe(false);
    }
  });
});
