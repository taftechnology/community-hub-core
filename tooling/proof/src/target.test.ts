import { createServer } from "node:https";
import type { AddressInfo } from "node:net";

import { createRehearsalCerts } from "@community-hub/local-stack/certs";
import { describe, expect, it } from "vitest";

import type { S3Like } from "./aws.js";
import { clearKnownValues, refusedKinds } from "./filter.js";
import { InboxTimeout, readMessage, type InboxSource, type SinkRecord } from "./inbox.js";
import { contextOptions } from "./screens.js";
import { SecretStore } from "./secrets.js";
import {
  createLocalTarget,
  createStagingTarget,
  launchBrowser,
  LOCAL_NAMES,
  newTargetContext,
  NotALocalName,
  stagingTarget,
  type ProofTarget,
} from "./target.js";
import { fakePage } from "../journeys/lib/fake-page.js";

const STRIPE_URL = "https://checkout.stripe.com/c/pay/cs_test_a1B2c3D4";
const LOCAL_URL = "https://checkout.localhost/pay/cs_test_local_0123456789abcdef";
const noSink = { records: (): SinkRecord[] => [] };

describe("the staging target", () => {
  it("refuses checkout.localhost and the local session shape", () => {
    expect(stagingTarget.checkout.isCheckoutUrl(LOCAL_URL)).toBe(false);
    expect(() => stagingTarget.checkout.assertCheckoutUrl(LOCAL_URL)).toThrow();
    expect(stagingTarget.checkout.isCheckoutUrl(STRIPE_URL)).toBe(true);
    expect(stagingTarget.acceptsName("checkout.localhost")).toBe(false);
    expect(stagingTarget.acceptsName("localhost")).toBe(false);
    expect(stagingTarget.acceptsName("admin.staging.example.invalid")).toBe(true);
  });

  it("does not pay on checkout.localhost", async () => {
    const { page, log, setUrl } = fakePage();
    setUrl(LOCAL_URL);
    await expect(stagingTarget.checkout.pay(page, "a@inbox.example.invalid")).rejects.toThrow(
      "not a Stripe test-mode session",
    );
    expect(log.some((entry) => entry.startsWith("click"))).toBe(false);
  });

  it("passes no launch arguments and no resolver rules to the browser", async () => {
    let launched: unknown;
    await launchBrowser(stagingTarget, {
      launch: async (options) => {
        launched = options;
        return {};
      },
    });
    expect(launched).toEqual({});
    expect(JSON.stringify(launched)).not.toContain("resolver");
  });

  it("opens each context with the unchanged options, without ignoreHTTPSErrors", async () => {
    let opened: unknown;
    await newTargetContext(
      stagingTarget,
      {
        newContext: async (options) => {
          opened = options;
          return {};
        },
      },
      "light",
    );
    expect(opened).toEqual(contextOptions("light"));
    expect(opened).not.toHaveProperty("ignoreHTTPSErrors");
    expect(stagingTarget.contextOptions("dark")).not.toHaveProperty("ignoreHTTPSErrors");
  });
});

// ---- the staging inbox keeps A1's checks -------------------------------------------------------

const ZONE = "staging.example.invalid";
const SEND = `mail.${ZONE}`;
const TO = `proof-owner-abcdefgh@inbox.${ZONE}`;
const GOOD_AUTH = `amazonses.com; spf=pass; dkim=pass header.i=@${SEND}; dmarc=pass header.from=${SEND};`;

function mime(options: { auth?: string; spam?: string; virus?: string } = {}): string {
  return [
    `X-SES-Spam-Verdict: ${options.spam ?? "PASS"}`,
    `X-SES-Virus-Verdict: ${options.virus ?? "PASS"}`,
    `Authentication-Results: ${options.auth ?? GOOD_AUTH}`,
    `From: Community Hub <no-reply@${SEND}>`,
    `To: ${TO}`,
    "Subject: Your sign-in code",
    "",
    "Your sign-in code is 48151623.",
  ].join("\r\n");
}

function stagingInboxFor(raw: string): InboxSource {
  const s3 = {
    async send(command: { constructor: { name: string } }) {
      if (command.constructor.name === "ListObjectsV2Command") {
        return { Contents: [{ Key: "mail/a", LastModified: new Date(0) }] };
      }
      if (command.constructor.name === "GetObjectCommand") {
        return { Body: { transformToString: async () => raw } };
      }
      return {};
    },
  } as unknown as S3Like;
  const target = createStagingTarget({ s3 });
  const source = target.inbox({ zone: ZONE, inboxBucket: "bucket", accountId: "111111111111" });
  let clock = 0;
  return {
    ...source,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms;
    },
  } as InboxSource;
}

describe("the staging inbox source", () => {
  const want = { recipient: TO, kind: "sign-in" } as const;

  it("returns the code from a message that passes every check", async () => {
    expect(await readMessage(stagingInboxFor(mime()), want)).toBe("48151623");
  });

  for (const [name, options] of [
    ["a DKIM failure", { auth: GOOD_AUTH.replace("dkim=pass", "dkim=fail") }],
    ["a DMARC failure", { auth: GOOD_AUTH.replace("dmarc=pass", "dmarc=fail") }],
    ["a spam verdict", { spam: "FAIL" }],
    ["a virus verdict", { virus: "FAIL" }],
  ] as const) {
    it(`still refuses a message with ${name}`, async () => {
      await expect(readMessage(stagingInboxFor(mime(options)), want)).rejects.toBeInstanceOf(
        InboxTimeout,
      );
    });
  }
});

// ---- the local target --------------------------------------------------------------------------

describe("the local target", () => {
  const local = (): ProofTarget => createLocalTarget({ sink: noSink });

  it("refuses checkout.stripe.com", async () => {
    expect(local().checkout.isCheckoutUrl(STRIPE_URL)).toBe(false);
    expect(() => local().checkout.assertCheckoutUrl(STRIPE_URL)).toThrow();
    const { page, log, setUrl } = fakePage();
    setUrl(STRIPE_URL);
    await expect(local().checkout.pay(page, "a@inbox.example.invalid")).rejects.toThrow(
      "not the local rehearsal",
    );
    expect(log.some((entry) => entry.startsWith("click"))).toBe(false);
  });

  it("accepts only the fake's own session on checkout.localhost", () => {
    const rules = local().checkout;
    expect(rules.isCheckoutUrl(LOCAL_URL)).toBe(true);
    for (const bad of [
      "https://checkout.localhost/pay/cs_test_0123456789abcdef",
      "https://checkout.localhost/pay/cs_test_local_0123456789ABCDEF",
      "https://checkout.localhost/pay/cs_test_local_0123",
      "http://checkout.localhost/pay/cs_test_local_0123456789abcdef",
      "https://checkout.localhost:8443/pay/cs_test_local_0123456789abcdef",
      "https://api.localhost/pay/cs_test_local_0123456789abcdef",
      "https://checkout.localhost.evil.example.invalid/pay/cs_test_local_0123456789abcdef",
      "https://user@checkout.localhost/pay/cs_test_local_0123456789abcdef",
    ]) {
      expect(rules.isCheckoutUrl(bad)).toBe(false);
    }
  });

  it("clicks Pay on its own session, and types no card", async () => {
    const { page, log, setUrl } = fakePage();
    setUrl(LOCAL_URL);
    await local().checkout.pay(page, "a@inbox.example.invalid");
    expect(log).toEqual(['click role(button,"Pay",exact)']);
  });

  it("refuses any name that does not end in .localhost", () => {
    const target = local();
    for (const name of LOCAL_NAMES) {
      expect(target.acceptsName(name)).toBe(true);
    }
    for (const bad of [
      "localhost",
      "localhost.evil.com",
      "evil-localhost",
      "x.localhost.com",
      "api.localhost.",
      "api.localhost.evil.example.invalid",
      "checkout.stripe.com",
      "admin.staging.example.invalid",
      "evil.com/.localhost",
      ".localhost",
      "",
    ]) {
      expect(target.acceptsName(bad)).toBe(false);
    }
  });

  it("will not be built with a name outside .localhost", () => {
    for (const bad of ["localhost.evil.com", "evil-localhost", "x.localhost.com"]) {
      expect(() => createLocalTarget({ sink: noSink, names: ["api.localhost", bad] })).toThrow(
        NotALocalName,
      );
    }
  });

  it("maps each .localhost name's port 443 to the proxy, and nothing else", async () => {
    let launched: { args?: string[] } | undefined;
    await launchBrowser(local(), {
      launch: async (options) => {
        launched = options;
        return {};
      },
    });
    expect(launched?.args).toHaveLength(1);
    const rules = (launched?.args?.[0] ?? "").replace("--host-resolver-rules=", "").split(",");
    expect(rules).toEqual(
      [...LOCAL_NAMES, "*.proof.localhost"].map((name) => `MAP ${name}:443 127.0.0.1:8443`),
    );
    for (const rule of rules) {
      const host = /^MAP (\S+):443 127\.0\.0\.1:8443$/.exec(rule)?.[1] ?? "";
      expect(host.endsWith(".localhost")).toBe(true);
    }
  });

  it("accepts the local certificate in its contexts, and only there", async () => {
    let opened: unknown;
    await newTargetContext(
      local(),
      {
        newContext: async (options) => {
          opened = options;
          return {};
        },
      },
      "light",
    );
    expect(opened).toEqual({ ...contextOptions("light"), ignoreHTTPSErrors: true });
  });

  describe("reads mail from the sink", () => {
    const ADDRESS = "proof-owner-abcdefgh@inbox.local.example.invalid";
    const base = new Date("2026-12-07T00:00:00Z");
    function sinkWith(records: SinkRecord[]) {
      let clock = 0;
      const target = createLocalTarget({
        sink: { records: () => records },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      });
      return target.inbox({ zone: "", inboxBucket: "", accountId: "" });
    }

    it("returns the newest sign-in code once, then the next one, then times out", async () => {
      const inbox = sinkWith([
        { kind: "otp", to: ADDRESS, code: "11111111", at: base },
        { kind: "otp", to: ADDRESS, code: "22222222", at: new Date(base.getTime() + 1) },
      ]);
      const want = { recipient: ADDRESS.toUpperCase(), kind: "sign-in" } as const;
      expect(await readMessage(inbox, want)).toBe("22222222");
      expect(await readMessage(inbox, want)).toBe("11111111");
      await expect(readMessage(inbox, want)).rejects.toBeInstanceOf(InboxTimeout);
    });

    it("returns an invitation as the #invite= fragment, and registers it like a staging one", async () => {
      clearKnownValues();
      const inbox = sinkWith([
        {
          kind: "invitation",
          to: ADDRESS,
          link: "https://admin.localhost/#invite=tokenABC-_123",
          at: base,
        },
        { kind: "notice", to: ADDRESS, at: base },
      ]);
      const fragment = await readMessage(inbox, { recipient: ADDRESS, kind: "invitation" });
      expect(fragment).toBe("#invite=tokenABC-_123");
      new SecretStore().setSecret(ADDRESS, "inviteLink", fragment);
      expect(refusedKinds("saw tokenABC-_123 here")).toContain("secret-value");
      clearKnownValues();
    });

    it("does not hand one address another address's mail", async () => {
      const inbox = sinkWith([
        { kind: "otp", to: "other@inbox.local.example.invalid", code: "33333333", at: base },
      ]);
      await expect(
        readMessage(inbox, { recipient: ADDRESS, kind: "sign-in" }),
      ).rejects.toBeInstanceOf(InboxTimeout);
    });
  });
});

describe("how each target calls the API", () => {
  it("names the API origin of its own run", () => {
    expect(stagingTarget.apiOrigin("staging.example.test")).toBe(
      "https://au.api.staging.example.test",
    );
    expect(createLocalTarget({ sink: noSink }).apiOrigin("proof.localhost")).toBe(
      "https://api.localhost",
    );
  });

  it("local: sends to the proxy on loopback under the address's own name, and follows nothing", async () => {
    const certs = createRehearsalCerts();
    const seen: { host: string | undefined; url: string | undefined; body: string }[] = [];
    const server = createServer(certs.servers["api.localhost"], (request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        seen.push({
          host: request.headers.host,
          url: request.url,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        response.writeHead(302, { location: "https://elsewhere.test/" });
        response.end("moved");
      });
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      const target = createLocalTarget({ sink: noSink, port });
      await expect(
        target.send({
          url: "https://proof-0a1b2c3d.proof.localhost/api/mobile/auth/send-otp?x=1",
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"a":1}',
        }),
      ).resolves.toEqual({ status: 302, text: "moved" });
      expect(seen).toEqual([
        {
          host: "proof-0a1b2c3d.proof.localhost",
          url: "/api/mobile/auth/send-otp?x=1",
          body: '{"a":1}',
        },
      ]);
    } finally {
      server.close();
      certs.dispose();
    }
  }, 30_000);

  it("local: refuses a name that is not .localhost before it connects", async () => {
    const target = createLocalTarget({ sink: noSink, port: 1 });
    await expect(
      target.send({ url: "https://elsewhere.test/api/x", method: "GET", headers: {} }),
    ).rejects.toThrow(NotALocalName);
  });
});

describe("a published file, fetched with no session", () => {
  const PDF = "https://files.invalid/p/00000000-0000-4000-8000-000000000000.pdf";
  const stored = new Map([
    ["p/00000000-0000-4000-8000-000000000000.pdf", { bytes: Buffer.from("%PDF-1.4") }],
  ]);

  it("locally answers from the stand-in bucket: there, then 404 once removed", async () => {
    const publicObjects = new Map(stored);
    const target = createLocalTarget({ sink: noSink, publicObjects });
    expect(await target.publicFile(PDF)).toEqual({ status: 200, text: "%PDF-1.4" });
    publicObjects.clear();
    expect(await target.publicFile(PDF)).toEqual({ status: 404, text: "" });
  });

  it("locally refuses another files address, and a run that was given no bucket", async () => {
    const target = createLocalTarget({ sink: noSink, publicObjects: stored });
    await expect(target.publicFile("https://files.example.invalid/p/x.pdf")).rejects.toThrow(
      "files address",
    );
    await expect(createLocalTarget({ sink: noSink }).publicFile(PDF)).rejects.toThrow(
      "stand-in bucket",
    );
  });

  it("on staging fetches https only", async () => {
    await expect(
      createStagingTarget().publicFile("http://files.example.invalid/a"),
    ).rejects.toThrow("https");
  });
});
