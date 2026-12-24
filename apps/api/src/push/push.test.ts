import { generateKeyPairSync } from "node:crypto";
import {
  connect,
  constants,
  createServer,
  type Http2Server,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from "node:http2";
import type { AddressInfo } from "node:net";

import type { PushSend } from "@community-hub/communications";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createAppleProvider, type AppleProvider } from "./apple.js";
import { createGoogleProvider } from "./google.js";
import { readPushKeys, type PushKeys } from "./push-settings.js";
import { readToken, testKeys } from "../testing.js";

// The two adapters against stand-ins for Apple and Google. Tokens and keys are synthetic.

const made = testKeys({ token_uri: "https://attacker.example.test/token" });
const keys = (() => {
  const read = readPushKeys(made.json);
  if (read.state !== "ok") {
    throw new Error("test keys did not read");
  }
  return read.keys;
})() satisfies PushKeys;

const NOW = new Date("2031-03-04T05:06:07.000Z");
const TOKEN = "synthetic-device-token";
const push: PushSend = {
  token: TOKEN,
  heading: "Synthetic Parish",
  text: "New event: Synthetic item",
  data: { site_url: "https://synthetic.example.test", type: "event", id: "item-1" },
  expiresAt: new Date(NOW.getTime() + 3_600_000),
  collapseId: "notification-1",
  topic: "org.example.synthetic",
};

describe("the keys", () => {
  it("reads a whole value, and says missing for none", () => {
    expect(readPushKeys(made.json).state).toBe("ok");
    expect(readPushKeys(undefined)).toEqual({ state: "missing" });
    expect(readPushKeys("")).toEqual({ state: "missing" });
  });

  it("keeps only the fields it names", () => {
    const read = readPushKeys(
      JSON.stringify({
        apple: { ...made.value.apple, host: "https://attacker.example.test" },
        google: made.value.google,
      }),
    );
    if (read.state !== "ok") {
      throw new Error("test keys did not read");
    }
    expect(Object.keys(read.keys)).toEqual(["apple", "google"]);
    expect(Object.keys(read.keys.apple)).toEqual(["teamId", "keyId", "key"]);
    expect(Object.keys(read.keys.google)).toEqual(["projectId", "clientEmail", "key"]);
  });

  it("refuses anything malformed, with nothing of the value", () => {
    const { apple, google } = made.value;
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const other = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const pem = (key: typeof rsa.privateKey) => key.export({ type: "pkcs8", format: "pem" });
    for (const value of [
      "not json",
      "null",
      "[]",
      JSON.stringify({ apple }),
      JSON.stringify({ google }),
      JSON.stringify({ apple: { ...apple, team_id: "" }, google }),
      JSON.stringify({ apple: { ...apple, key_id: 7 }, google }),
      JSON.stringify({ apple: { ...apple, private_key: pem(rsa.privateKey) }, google }),
      JSON.stringify({ apple: { ...apple, private_key: pem(other.privateKey) }, google }),
      JSON.stringify({ apple, google: { ...google, private_key: apple.private_key } }),
      JSON.stringify({ apple, google: { ...google, private_key: "nonsense" } }),
      JSON.stringify({ apple, google: { ...google, project_id: "../../elsewhere" } }),
      JSON.stringify({ apple, google: { ...google, client_email: "nobody" } }),
    ]) {
      expect(readPushKeys(value)).toEqual({ state: "invalid" });
    }
  });
});

// ---- Apple ----

interface Seen {
  headers: IncomingHttpHeaders;
  body: string;
}

type Handler = (stream: ServerHttp2Stream) => void;

const opened: { server: Http2Server; provider: AppleProvider }[] = [];

afterEach(async () => {
  for (const { server, provider } of opened.splice(0)) {
    provider.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

const reply =
  (status: number, body?: unknown): Handler =>
  (stream) => {
    stream.respond({ ":status": status });
    stream.end(body === undefined ? undefined : JSON.stringify(body));
  };

async function apple(handler: Handler, options: { now?: () => Date; timeoutMs?: number } = {}) {
  const seen: Seen[] = [];
  const origins: string[] = [];
  const sessions = new Set<ServerHttp2Session>();
  const server = createServer();
  server.on("session", (session) => {
    sessions.add(session);
    session.on("error", () => {});
  });
  server.on("stream", (stream, headers) => {
    let body = "";
    stream.on("error", () => {});
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      body += chunk;
    });
    stream.on("end", () => {
      seen.push({ headers, body });
      handler(stream);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const provider = createAppleProvider({
    keys: keys.apple,
    now: options.now ?? (() => NOW),
    connect: (origin) => {
      origins.push(origin);
      return connect(`http://127.0.0.1:${String(port)}`);
    },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  opened.push({ server, provider });
  return { provider, seen, origins, sessions };
}

describe("Apple", () => {
  it("asks Apple's fixed address for exactly this", async () => {
    const stub = await apple(reply(200));
    expect(await stub.provider.send(push)).toEqual({ kind: "sent" });
    expect(stub.origins).toEqual(["https://api.push.apple.com"]);
    const { headers, body } = stub.seen[0]!;
    expect(headers).toMatchObject({
      ":method": "POST",
      ":path": `/3/device/${TOKEN}`,
      "apns-topic": "org.example.synthetic",
      "apns-push-type": "alert",
      "apns-expiration": String(push.expiresAt.getTime() / 1000),
      "apns-collapse-id": "notification-1",
    });
    expect(JSON.parse(body)).toEqual({
      aps: { alert: { title: push.heading, body: push.text }, sound: "default" },
      ...push.data,
    });
    const token = readToken(
      String(headers.authorization).slice("bearer ".length),
      made.applePublic,
    );
    expect(token).toEqual({
      header: { alg: "ES256", kid: "SYNTHKEY01", typ: "JWT" },
      claims: { iss: "SYNTHTEAM1", iat: Math.floor(NOW.getTime() / 1000) },
      verified: true,
    });
  });

  it("keeps a token out of the address's structure", async () => {
    const stub = await apple(reply(200));
    await stub.provider.send({ ...push, token: "a/../b?c" });
    expect(stub.seen[0]!.headers[":path"]).toBe("/3/device/a%2F..%2Fb%3Fc");
  });

  it("makes its token once in 30 minutes, whatever the connection", async () => {
    let at = NOW.getTime();
    const stub = await apple(reply(200), { now: () => new Date(at) });
    await stub.provider.send(push);
    at += 29 * 60_000;
    await stub.provider.send(push);
    at += 60_000;
    await stub.provider.send(push);
    const tokens = stub.seen.map((one) => one.headers.authorization);
    expect(tokens[1]).toBe(tokens[0]);
    expect(tokens[2]).not.toBe(tokens[0]);
  });

  it("reads each answer", async () => {
    const at = NOW.getTime() - 1000;
    const cases: [number, unknown, unknown][] = [
      [410, { reason: "Unregistered", timestamp: at }, { kind: "gone", at: new Date(at) }],
      [410, undefined, { kind: "gone", at: null }],
      [400, { reason: "BadDeviceToken" }, { kind: "bad_token" }],
      [400, { reason: "DeviceTokenNotForTopic" }, { kind: "bad_token" }],
      [400, { reason: "PayloadTooLarge" }, { kind: "rejected" }],
      [404, { reason: `BadPath ${TOKEN}` }, { kind: "rejected" }],
      [403, { reason: "InvalidProviderToken" }, { kind: "key_refused" }],
      [429, { reason: "TooManyRequests" }, { kind: "phone_wait" }],
      [500, undefined, { kind: "platform_wait", ms: 15 * 60_000 }],
      [503, { reason: "Shutdown" }, { kind: "platform_wait", ms: 15 * 60_000 }],
    ];
    let next = 0;
    const stub = await apple((stream) => {
      const [status, body] = cases[next++]!;
      reply(status, body)(stream);
    });
    for (const [status, , outcome] of cases) {
      expect([status, await stub.provider.send(push)]).toEqual([status, outcome]);
    }
  });

  it("is unsure when the request left and no answer came", async () => {
    const dropped = await apple((stream) => stream.session!.destroy());
    expect(await dropped.provider.send(push)).toEqual({ kind: "unsure" });
    const silent = await apple(() => {}, { timeoutMs: 200 });
    expect(await silent.provider.send(push)).toEqual({ kind: "unsure" });
    const reset = await apple((stream) => stream.close(constants.NGHTTP2_INTERNAL_ERROR));
    expect(await reset.provider.send(push)).toEqual({ kind: "unsure" });
  });

  it("says nothing was sent when Apple refuses the stream", async () => {
    const stub = await apple((stream) => stream.close(constants.NGHTTP2_REFUSED_STREAM));
    expect(await stub.provider.send(push)).toEqual({ kind: "not_sent" });
  });

  it("says nothing was sent when the connection never opens, and tries again", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise((resolve) => server.close(resolve));
    let tries = 0;
    const provider = createAppleProvider({
      keys: keys.apple,
      now: () => NOW,
      connect: () => {
        tries += 1;
        return connect(`http://127.0.0.1:${String(port)}`);
      },
    });
    expect(await provider.send(push)).toEqual({ kind: "not_sent" });
    expect(await provider.send(push)).toEqual({ kind: "not_sent" });
    expect(tries).toBe(2);
    provider.close();
  });
});

describe("Apple's connection", () => {
  const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it("is kept for a minute of quiet, and replaced after more", async () => {
    let at = NOW.getTime();
    const stub = await apple(reply(200), { now: () => new Date(at) });
    await stub.provider.send(push);
    at += 60_000;
    await stub.provider.send(push);
    expect(stub.sessions.size).toBe(1);
    at += 60_001;
    expect(await Promise.all([stub.provider.send(push), stub.provider.send(push)])).toEqual([
      { kind: "sent" },
      { kind: "sent" },
    ]);
    expect(stub.sessions.size).toBe(2);
    expect([...stub.sessions][0]!.closed || [...stub.sessions][0]!.destroyed).toBe(true);
  });

  it("takes nothing new after a request times out, and lets the others finish", async () => {
    let requests = 0;
    const stub = await apple(
      (stream) => {
        requests += 1;
        if (requests === 2) {
          setTimeout(() => reply(200)(stream), 450);
        } else if (requests === 3) {
          reply(200)(stream);
        }
      },
      { timeoutMs: 600 },
    );
    const silent = stub.provider.send(push);
    await later(300);
    const inFlight = stub.provider.send(push);
    expect(await silent).toEqual({ kind: "unsure" });
    expect(await stub.provider.send(push)).toEqual({ kind: "sent" });
    expect(stub.sessions.size).toBe(2);
    expect(await inFlight).toEqual({ kind: "sent" });
  });
});

// ---- Google ----

interface Call {
  url: string;
  init: RequestInit;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const access = () => json(200, { access_token: "synthetic-access", expires_in: 3599 });
const fcmError = (status: number, errorCode: string, headers: Record<string, string> = {}) =>
  json(status, { error: { status: "SOMETHING", details: [{ errorCode }] } }, headers);

function google(
  send: (call: Call) => Response,
  token: (call: Call) => Response = access,
  now: () => Date = () => NOW,
) {
  const calls: Call[] = [];
  const provider = createGoogleProvider({
    keys: keys.google,
    now,
    fetch: (async (url: string, init: RequestInit) => {
      const call = { url, init };
      calls.push(call);
      return url.includes("/token") ? token(call) : send(call);
    }) as typeof fetch,
  });
  return { provider, calls, tokens: () => calls.filter((call) => call.url.includes("/token")) };
}

const android: PushSend = { ...push, topic: null };

describe("Google", () => {
  it("asks Google's fixed addresses for exactly this, whatever the key says", async () => {
    const stub = google(() => json(200, { name: "projects/synthetic-project/messages/1" }));
    expect(await stub.provider.send(android)).toEqual({ kind: "sent" });
    const [asked, sent] = stub.calls;
    expect(asked!.url).toBe("https://oauth2.googleapis.com/token");
    expect(asked!.init.redirect).toBe("error");
    const form = new URLSearchParams(asked!.init.body as string);
    expect(form.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const iat = Math.floor(NOW.getTime() / 1000);
    expect(readToken(form.get("assertion")!, made.googlePublic)).toEqual({
      header: { alg: "RS256", typ: "JWT" },
      claims: {
        iss: "push@synthetic-project.example.test",
        scope: "https://www.googleapis.com/auth/firebase.messaging",
        aud: "https://oauth2.googleapis.com/token",
        iat,
        exp: iat + 3600,
      },
      verified: true,
    });
    expect(sent!.url).toBe(
      "https://fcm.googleapis.com/v1/projects/synthetic-project/messages:send",
    );
    expect(sent!.init).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer synthetic-access", "content-type": "application/json" },
    });
    expect(JSON.parse(sent!.init.body as string)).toEqual({
      message: {
        token: TOKEN,
        notification: { title: push.heading, body: push.text },
        data: push.data,
        android: {
          ttl: "3600s",
          notification: { channel_id: "community", tag: "notification-1" },
        },
      },
    });
  });

  it("asks for one token for a batch, and keeps it for under an hour", async () => {
    let at = NOW.getTime();
    const stub = google(
      () => json(200, {}),
      access,
      () => new Date(at),
    );
    await Promise.all([stub.provider.send(android), stub.provider.send(android)]);
    at += 54 * 60_000;
    await stub.provider.send(android);
    expect(stub.tokens()).toHaveLength(1);
    at += 60_000;
    await stub.provider.send(android);
    expect(stub.tokens()).toHaveLength(2);
  });

  // Node's fetch can't use a connection again while an answer on it is unread.
  it("reads an answer to the end when its words aren't needed", async () => {
    for (const status of [200, 429, 503]) {
      const response = json(status, {});
      await google(() => response).provider.send(android);
      expect([status, response.bodyUsed]).toEqual([status, true]);
      // The token call too.
      if (status !== 200) {
        const refused = json(status, {});
        await google(
          () => json(200, {}),
          () => refused,
        ).provider.send(android);
        expect([status, refused.bodyUsed]).toEqual([status, true]);
      }
    }
    const forbidden = json(403, {});
    await google(
      () => json(200, {}),
      () => forbidden,
    ).provider.send(android);
    expect(forbidden.bodyUsed).toBe(true);
  });

  it("stays sent when the rest of the answer can't be read", async () => {
    const broken = new Response(
      new ReadableStream({
        pull: (controller) => {
          controller.error(new Error("synthetic"));
        },
      }),
      { status: 200 },
    );
    expect(await google(() => broken).provider.send(android)).toEqual({ kind: "sent" });
    expect(broken.bodyUsed).toBe(true);
  });

  it("reads each answer", async () => {
    const wait = (ms: number) => ({ kind: "platform_wait", ms });
    const inTwoHours = new Date(NOW.getTime() + 7_200_000).toUTCString();
    const cases: [Response, unknown][] = [
      [fcmError(404, "UNREGISTERED"), { kind: "gone", at: null }],
      [fcmError(404, "OTHER"), { kind: "rejected" }],
      [fcmError(403, "SENDER_ID_MISMATCH"), { kind: "bad_token" }],
      [json(400, { error: { status: "INVALID_ARGUMENT" } }), { kind: "bad_token" }],
      [fcmError(400, `SOMETHING ${TOKEN}`), { kind: "rejected" }],
      [fcmError(429, "QUOTA_EXCEEDED"), wait(60_000)],
      [fcmError(429, "QUOTA_EXCEEDED", { "retry-after": "5" }), wait(60_000)],
      [fcmError(429, "QUOTA_EXCEEDED", { "retry-after": "300" }), wait(300_000)],
      [fcmError(503, "UNAVAILABLE", { "retry-after": inTwoHours }), wait(3_600_000)],
      [fcmError(500, "INTERNAL"), wait(60_000)],
      [fcmError(401, "THIRD_PARTY_AUTH_ERROR"), { kind: "key_refused" }],
      [fcmError(403, "PERMISSION_DENIED"), { kind: "key_refused" }],
      [new Response("not json", { status: 418 }), { kind: "rejected" }],
    ];
    for (const [response, outcome] of cases) {
      const stub = google(() => response);
      expect([response.status, await stub.provider.send(android)]).toEqual([
        response.status,
        outcome,
      ]);
    }
  });

  it("asks for a new token after Google refuses one", async () => {
    const stub = google(() => fcmError(401, "UNAUTHENTICATED"));
    await stub.provider.send(android);
    await stub.provider.send(android);
    expect(stub.tokens()).toHaveLength(2);
  });

  it("tells a request that never left from one whose answer was lost", async () => {
    const failing = (code?: string) =>
      google(() => {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: code === undefined ? undefined : { code },
        });
      });
    expect(await failing("ECONNREFUSED").provider.send(android)).toEqual({ kind: "not_sent" });
    expect(await failing("ENOTFOUND").provider.send(android)).toEqual({ kind: "not_sent" });
    expect(await failing("UND_ERR_CONNECT_TIMEOUT").provider.send(android)).toEqual({
      kind: "not_sent",
    });
    expect(await failing("ECONNRESET").provider.send(android)).toEqual({ kind: "unsure" });
    expect(await failing().provider.send(android)).toEqual({ kind: "unsure" });
  });

  it("waits longer than Node takes to give up opening a connection", async () => {
    // Node's fetch stops connecting after 10 seconds. An abort at the same moment would hide that
    // nothing was sent.
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const stub = google(() => json(200, {}));
    await stub.provider.send(android);
    expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([15_000, 15_000]);
    timeout.mockRestore();
  });

  it("sends nothing to a phone without a token", async () => {
    const cases: [() => Response, unknown][] = [
      [() => json(400, { error: "invalid_grant" }), { kind: "key_refused" }],
      [() => json(200, {}), { kind: "key_refused" }],
      [() => json(503, {}), { kind: "platform_wait", ms: 60_000 }],
      [
        () => {
          throw new TypeError("fetch failed");
        },
        { kind: "not_sent" },
      ],
    ];
    for (const [token, outcome] of cases) {
      const stub = google(() => json(200, {}), token);
      expect(await stub.provider.send(android)).toEqual(outcome);
      expect(stub.calls).toHaveLength(1);
    }
  });
});
