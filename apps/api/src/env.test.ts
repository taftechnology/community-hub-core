import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { decodePublicRateLimitKey, readServiceEnv } from "./env.js";

const pem = readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), "../certs/rds-ap-southeast-2-bundle.pem"),
  "utf8",
);

const mrk = `arn:aws:kms:ap-southeast-2:123456789012:key/mrk-${"ab".repeat(16)}`;

function complete(): NodeJS.ProcessEnv {
  return {
    PORT: "8080",
    PGPORT: "5432",
    AWS_REGION: "ap-southeast-2",
    NODE_ENV: "test",
    COMMUNITY_HUB_ENVIRONMENT: "staging",
    API_HOSTNAME: "au.api.example.test",
    AUTH_HOSTNAME: "auth.au.example.test",
    WEBHOOKS_HOSTNAME: "webhooks.au.example.test",
    OPS_HOSTNAME: "ops.au.example.test",
    PGHOST: "db.internal",
    PGDATABASE: "communityhub",
    PGUSER_APP: "app",
    PGUSER_IDENTITY: "identity",
    PGUSER_PLATFORM: "platform",
    PGPASSWORD_APP: "pw-app",
    PGPASSWORD_IDENTITY: "pw-identity",
    PGPASSWORD_PLATFORM: "pw-platform",
    ENVELOPE_KEY_ARN: mrk,
    APP_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:app",
    IDENTITY_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:identity",
    PLATFORM_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:platform",
  };
}

describe("readServiceEnv", () => {
  it("accepts a synthetic mrk envelope key and the pinned bundle", () => {
    const read = readServiceEnv(complete(), pem);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.env.PORT).toBe(8080);
      expect(read.env.ENVELOPE_KEY_ARN).toBe(mrk);
    }
  });

  it("rejects a missing host, an alias ARN, an uppercase key id, a changed bundle, and duplicate hostnames", () => {
    const missing = complete();
    delete missing.PGHOST;
    expect(readServiceEnv(missing, pem)).toEqual({ ok: false });

    expect(
      readServiceEnv(
        {
          ...complete(),
          ENVELOPE_KEY_ARN: "arn:aws:kms:ap-southeast-2:123456789012:alias/envelope",
        },
        pem,
      ),
    ).toEqual({ ok: false });

    expect(
      readServiceEnv(
        {
          ...complete(),
          ENVELOPE_KEY_ARN:
            "arn:aws:kms:ap-southeast-2:123456789012:key/AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE",
        },
        pem,
      ),
    ).toEqual({ ok: false });

    expect(readServiceEnv(complete(), `${pem}x`)).toEqual({ ok: false });

    const shared = complete();
    shared.OPS_HOSTNAME = shared.API_HOSTNAME;
    expect(readServiceEnv(shared, pem)).toEqual({ ok: false });
  });

  describe("COMMUNITY_HOST_ZONE", () => {
    it("is optional and left out when unset", () => {
      const read = readServiceEnv(complete(), pem);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect("COMMUNITY_HOST_ZONE" in read.env).toBe(false);
      }
    });

    it("accepts a lowercase multi-label zone", () => {
      const read = readServiceEnv({ ...complete(), COMMUNITY_HOST_ZONE: "example.test" }, pem);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.env.COMMUNITY_HOST_ZONE).toBe("example.test");
      }
    });

    it.each([
      "Example.test",
      "localhost",
      "-example.test",
      "example.test.",
      "https://example.test",
      "exa mple.test",
      "*.example.test",
      "au.api.example.test",
      "ops.au.example.test",
    ])("refuses %s", (zone) => {
      expect(readServiceEnv({ ...complete(), COMMUNITY_HOST_ZONE: zone }, pem)).toEqual({
        ok: false,
      });
    });
  });

  describe("mail variables (MAIL_FROM_ADDRESS and SES_CONFIGURATION_SET)", () => {
    it("accepts when neither mail variable is set, returning env without the keys", () => {
      const read = readServiceEnv(complete(), pem);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect("MAIL_FROM_ADDRESS" in read.env).toBe(false);
        expect("SES_CONFIGURATION_SET" in read.env).toBe(false);
      }
    });

    it("accepts when both mail variables are valid, returning env with both keys", () => {
      const source = {
        ...complete(),
        MAIL_FROM_ADDRESS: "no-reply@mail.example.test",
        SES_CONFIGURATION_SET: "community-hub-otp",
      };
      const read = readServiceEnv(source, pem);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.env.MAIL_FROM_ADDRESS).toBe("no-reply@mail.example.test");
        expect(read.env.SES_CONFIGURATION_SET).toBe("community-hub-otp");
      }
    });

    it.each([
      ["only MAIL_FROM_ADDRESS", { MAIL_FROM_ADDRESS: "no-reply@mail.example.test" }],
      ["only SES_CONFIGURATION_SET", { SES_CONFIGURATION_SET: "community-hub-otp" }],
      [
        "address with a space",
        {
          MAIL_FROM_ADDRESS: "no reply@mail.example.test",
          SES_CONFIGURATION_SET: "valid-set",
        },
      ],
      [
        "address with LF",
        {
          MAIL_FROM_ADDRESS: "no\nreply@mail.example.test",
          SES_CONFIGURATION_SET: "valid-set",
        },
      ],
      [
        "address with CR",
        {
          MAIL_FROM_ADDRESS: "no\rreply@mail.example.test",
          SES_CONFIGURATION_SET: "valid-set",
        },
      ],
      [
        "address with CRLF",
        {
          MAIL_FROM_ADDRESS: "no\r\nreply@mail.example.test",
          SES_CONFIGURATION_SET: "valid-set",
        },
      ],
      [
        "address with <",
        {
          MAIL_FROM_ADDRESS: "<no-reply@mail.example.test",
          SES_CONFIGURATION_SET: "valid-set",
        },
      ],
      [
        "address with >",
        {
          MAIL_FROM_ADDRESS: "no-reply@mail.example.test>",
          SES_CONFIGURATION_SET: "valid-set",
        },
      ],
      [
        "address with two @",
        {
          MAIL_FROM_ADDRESS: "no@reply@mail.example.test",
          SES_CONFIGURATION_SET: "valid-set",
        },
      ],
      [
        "address with empty local part",
        {
          MAIL_FROM_ADDRESS: "@mail.example.test",
          SES_CONFIGURATION_SET: "valid-set",
        },
      ],
      [
        "address with empty domain",
        {
          MAIL_FROM_ADDRESS: "no-reply@",
          SES_CONFIGURATION_SET: "valid-set",
        },
      ],
      [
        "address empty string",
        {
          MAIL_FROM_ADDRESS: "",
          SES_CONFIGURATION_SET: "valid-set",
        },
      ],
      [
        "set name of 65 characters",
        {
          MAIL_FROM_ADDRESS: "no-reply@mail.example.test",
          SES_CONFIGURATION_SET: "a".repeat(65),
        },
      ],
      [
        "set name with a dot",
        {
          MAIL_FROM_ADDRESS: "no-reply@mail.example.test",
          SES_CONFIGURATION_SET: "set.name",
        },
      ],
    ])("rejects invalid configuration: %s", (_label, overrides) => {
      const source = {
        ...complete(),
        ...overrides,
      };
      expect(readServiceEnv(source, pem)).toEqual({ ok: false });
    });
  });

  describe("billing variables (BILLING_SECRET_ARN and ADMIN_ORIGIN)", () => {
    const validBillingArn =
      "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:ch-staging-billing-Ab12Cd";
    const validAdminOrigin = "https://admin.example.test";

    it("accepts when neither billing variable is set, returning env without the keys", () => {
      const read = readServiceEnv(complete(), pem);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect("BILLING_SECRET_ARN" in read.env).toBe(false);
        expect("ADMIN_ORIGIN" in read.env).toBe(false);
      }
    });

    it("accepts when both billing variables are valid, returning env with both keys", () => {
      const source = {
        ...complete(),
        BILLING_SECRET_ARN: validBillingArn,
        ADMIN_ORIGIN: validAdminOrigin,
      };
      const read = readServiceEnv(source, pem);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.env.BILLING_SECRET_ARN).toBe(validBillingArn);
        expect(read.env.ADMIN_ORIGIN).toBe(validAdminOrigin);
      }
    });

    it("accepts only ADMIN_ORIGIN without BILLING_SECRET_ARN, returning env.ADMIN_ORIGIN", () => {
      const source = {
        ...complete(),
        ADMIN_ORIGIN: validAdminOrigin,
      };
      const read = readServiceEnv(source, pem);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect("BILLING_SECRET_ARN" in read.env).toBe(false);
        expect(read.env.ADMIN_ORIGIN).toBe(validAdminOrigin);
      }
    });

    it("refuses an ADMIN_ORIGIN whose host equals another service hostname", () => {
      for (const key of [
        "API_HOSTNAME",
        "AUTH_HOSTNAME",
        "WEBHOOKS_HOSTNAME",
        "OPS_HOSTNAME",
      ] as const) {
        const base = complete();
        const matchedHost = base[key]!;
        expect(
          readServiceEnv(
            {
              ...base,
              ADMIN_ORIGIN: `https://${matchedHost}`,
            },
            pem,
          ),
        ).toEqual({ ok: false });

        expect(
          readServiceEnv(
            {
              ...base,
              BILLING_SECRET_ARN: validBillingArn,
              ADMIN_ORIGIN: `https://${matchedHost}`,
            },
            pem,
          ),
        ).toEqual({ ok: false });

        expect(
          readServiceEnv(
            {
              ...base,
              [key]: matchedHost.toUpperCase(),
              ADMIN_ORIGIN: `https://${matchedHost}`,
            },
            pem,
          ),
        ).toEqual({ ok: false });
      }
    });

    it("refuses BILLING_SECRET_ARN without ADMIN_ORIGIN", () => {
      const source = {
        ...complete(),
        BILLING_SECRET_ARN: validBillingArn,
      };
      expect(readServiceEnv(source, pem)).toEqual({ ok: false });
    });

    it("refuses an ADMIN_ORIGIN that is not an https origin", () => {
      expect(
        readServiceEnv(
          {
            ...complete(),
            ADMIN_ORIGIN: "http://admin.example.test",
          },
          pem,
        ),
      ).toEqual({ ok: false });

      expect(
        readServiceEnv(
          {
            ...complete(),
            BILLING_SECRET_ARN: validBillingArn,
            ADMIN_ORIGIN: "http://admin.example.test",
          },
          pem,
        ),
      ).toEqual({ ok: false });

      expect(
        readServiceEnv(
          {
            ...complete(),
            ADMIN_ORIGIN: "ftp://admin.example.test",
          },
          pem,
        ),
      ).toEqual({ ok: false });
    });

    it("refuses an ADMIN_ORIGIN with an explicit port", () => {
      for (const port of ["8443", "4443", "443"]) {
        const adminOrigin = `https://admin.example.test:${port}`;
        expect(readServiceEnv({ ...complete(), ADMIN_ORIGIN: adminOrigin }, pem)).toEqual({
          ok: false,
        });
        expect(
          readServiceEnv(
            { ...complete(), BILLING_SECRET_ARN: validBillingArn, ADMIN_ORIGIN: adminOrigin },
            pem,
          ),
        ).toEqual({ ok: false });
      }

      // The same host without a port is accepted, so the refusals above are about the port alone
      // and the origin check stays an exact match on https://<host>.
      const accepted = readServiceEnv({ ...complete(), ADMIN_ORIGIN: validAdminOrigin }, pem);
      expect(accepted.ok).toBe(true);
      if (accepted.ok) {
        expect(accepted.env.ADMIN_ORIGIN).toBe(validAdminOrigin);
      }
    });

    it.each([
      ["only BILLING_SECRET_ARN", { BILLING_SECRET_ARN: validBillingArn }],
      [
        "ARN in another region",
        {
          BILLING_SECRET_ARN:
            "arn:aws:secretsmanager:us-east-1:123456789012:secret:ch-staging-billing-Ab12Cd",
          ADMIN_ORIGIN: validAdminOrigin,
        },
      ],
      [
        "ARN whose name lacks -billing-",
        {
          BILLING_SECRET_ARN:
            "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:ch-staging-other-Ab12Cd",
          ADMIN_ORIGIN: validAdminOrigin,
        },
      ],
      [
        "origin with trailing slash (path)",
        {
          BILLING_SECRET_ARN: validBillingArn,
          ADMIN_ORIGIN: "https://admin.example.test/",
        },
      ],
      [
        "origin with subpath",
        {
          BILLING_SECRET_ARN: validBillingArn,
          ADMIN_ORIGIN: "https://admin.example.test/path",
        },
      ],
      [
        "http origin",
        {
          BILLING_SECRET_ARN: validBillingArn,
          ADMIN_ORIGIN: "http://admin.example.test",
        },
      ],
      [
        "origin with query",
        {
          BILLING_SECRET_ARN: validBillingArn,
          ADMIN_ORIGIN: "https://admin.example.test?foo=1",
        },
      ],
      [
        "origin with fragment",
        {
          BILLING_SECRET_ARN: validBillingArn,
          ADMIN_ORIGIN: "https://admin.example.test#bar",
        },
      ],
      [
        "wildcard origin",
        {
          BILLING_SECRET_ARN: validBillingArn,
          ADMIN_ORIGIN: "https://*.example.test",
        },
      ],
      [
        "origin with trailing dot in hostname",
        {
          BILLING_SECRET_ARN: validBillingArn,
          ADMIN_ORIGIN: "https://admin.example.test.",
        },
      ],
      [
        "origin with port",
        {
          BILLING_SECRET_ARN: validBillingArn,
          ADMIN_ORIGIN: "https://admin.example.test:8443",
        },
      ],
      [
        "origin with username",
        {
          BILLING_SECRET_ARN: validBillingArn,
          ADMIN_ORIGIN: "https://a@admin.example.test",
        },
      ],
      [
        "origin with /x path",
        {
          BILLING_SECRET_ARN: validBillingArn,
          ADMIN_ORIGIN: "https://admin.example.test/x",
        },
      ],
    ])("rejects invalid billing configuration: %s", (_label, overrides) => {
      const source = {
        ...complete(),
        ...overrides,
      };
      expect(readServiceEnv(source, pem)).toEqual({ ok: false });
    });
  });

  describe("public checkout variable (TURNSTILE_SECRET)", () => {
    it("is absent when unset or empty, and passes through when set", () => {
      const unset = readServiceEnv(complete(), pem);
      expect(unset.ok && "TURNSTILE_SECRET" in unset.env).toBe(false);
      const empty = readServiceEnv({ ...complete(), TURNSTILE_SECRET: "" }, pem);
      expect(empty.ok && "TURNSTILE_SECRET" in empty.env).toBe(false);
      const set = readServiceEnv({ ...complete(), TURNSTILE_SECRET: "synthetic-secret" }, pem);
      expect(set.ok && set.env.TURNSTILE_SECRET).toBe("synthetic-secret");
    });

    it("no longer reads a return origin from the environment", () => {
      const set = readServiceEnv(
        { ...complete(), GIVING_RETURN_ORIGIN: "https://parish.example.test" },
        pem,
      );
      expect(set.ok && "GIVING_RETURN_ORIGIN" in set.env).toBe(false);
    });
  });

  describe("giving variable (GIVING_SECRET_ARN)", () => {
    const validGivingArn =
      "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:ch-staging-giving-Ab12Cd";

    it("is absent from the env when unset or empty", () => {
      const unset = readServiceEnv(complete(), pem);
      expect(unset.ok).toBe(true);
      if (unset.ok) {
        expect("GIVING_SECRET_ARN" in unset.env).toBe(false);
      }
      const empty = readServiceEnv({ ...complete(), GIVING_SECRET_ARN: "" }, pem);
      expect(empty.ok).toBe(true);
      if (empty.ok) {
        expect("GIVING_SECRET_ARN" in empty.env).toBe(false);
      }
    });

    it("passes a valid ARN through, with no need for ADMIN_ORIGIN or the billing ARN", () => {
      const read = readServiceEnv({ ...complete(), GIVING_SECRET_ARN: validGivingArn }, pem);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.env.GIVING_SECRET_ARN).toBe(validGivingArn);
        expect("BILLING_SECRET_ARN" in read.env).toBe(false);
      }
    });

    it.each([
      ["another region", validGivingArn.replace("ap-southeast-2", "us-east-1")],
      ["a billing secret", validGivingArn.replace("-giving-", "-billing-")],
      ["no six-character suffix", validGivingArn.replace("-Ab12Cd", "")],
      ["a short account id", validGivingArn.replace("123456789012", "12345")],
      ["a plain string", "ch-staging-giving"],
    ])("rejects %s", (_label, arn) => {
      expect(readServiceEnv({ ...complete(), GIVING_SECRET_ARN: arn }, pem)).toEqual({
        ok: false,
      });
    });
  });

  describe("OPS_STATIC_DIR", () => {
    it("sets OPS_STATIC_DIR when present, and omits it when unset or empty", () => {
      const unset = complete();
      delete unset.OPS_STATIC_DIR;
      const readUnset = readServiceEnv(unset, pem);
      expect(readUnset.ok).toBe(true);
      if (readUnset.ok) {
        expect("OPS_STATIC_DIR" in readUnset.env).toBe(false);
      }

      const empty = { ...complete(), OPS_STATIC_DIR: "" };
      const readEmpty = readServiceEnv(empty, pem);
      expect(readEmpty.ok).toBe(true);
      if (readEmpty.ok) {
        expect("OPS_STATIC_DIR" in readEmpty.env).toBe(false);
      }

      const set = { ...complete(), OPS_STATIC_DIR: "/var/www/ops" };
      const readSet = readServiceEnv(set, pem);
      expect(readSet.ok).toBe(true);
      if (readSet.ok) {
        expect(readSet.env.OPS_STATIC_DIR).toBe("/var/www/ops");
      }
    });
  });
  describe("files variables", () => {
    const files = {
      FILES_BUCKET: "synthetic-private-files",
      PUBLIC_FILES_BUCKET: "synthetic-public-files",
      PUBLIC_FILES_BASE_URL: "https://files.example.test",
      PUBLIC_FILES_DISTRIBUTION_ID: "ESYNTHETIC0001",
    };

    it("leaves files unset when none of the four is present", () => {
      const read = readServiceEnv(complete(), pem);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.env.FILES).toBeUndefined();
      }
    });

    it("reads all four together", () => {
      const read = readServiceEnv({ ...complete(), ...files }, pem);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.env.FILES).toEqual({
          bucket: files.FILES_BUCKET,
          publicBucket: files.PUBLIC_FILES_BUCKET,
          publicBaseUrl: files.PUBLIC_FILES_BASE_URL,
          distributionId: files.PUBLIC_FILES_DISTRIBUTION_ID,
        });
      }
    });

    it.each(Object.keys(files))(
      "fails startup when only %s is missing (three of four set)",
      (key) => {
        const source: NodeJS.ProcessEnv = { ...complete(), ...files };
        delete source[key];
        expect(readServiceEnv(source, pem)).toEqual({ ok: false });
      },
    );

    it.each(Object.keys(files))("fails startup when only %s is set", (key) => {
      const source: NodeJS.ProcessEnv = { ...complete(), [key]: files[key as keyof typeof files] };
      expect(readServiceEnv(source, pem)).toEqual({ ok: false });
    });

    it("treats an empty value as unset", () => {
      const source = { ...complete(), ...files, PUBLIC_FILES_BUCKET: "" };
      expect(readServiceEnv(source, pem)).toEqual({ ok: false });
    });

    it.each([
      "http://files.example.test",
      "https://files.example.test/p",
      "https://files.example.test/",
      "https://files.example.test:8443",
      "https://files.example.test?x=1",
      "files.example.test",
    ])("fails startup for the base URL %s", (url) => {
      expect(readServiceEnv({ ...complete(), ...files, PUBLIC_FILES_BASE_URL: url }, pem)).toEqual({
        ok: false,
      });
    });

    it("fails startup for a bucket name that is not a bucket name or a bad distribution id", () => {
      expect(
        readServiceEnv({ ...complete(), ...files, FILES_BUCKET: "Not A Bucket" }, pem),
      ).toEqual({ ok: false });
      expect(
        readServiceEnv({ ...complete(), ...files, PUBLIC_FILES_DISTRIBUTION_ID: "not an id" }, pem),
      ).toEqual({ ok: false });
    });

    it("fails startup when the two buckets are the same bucket", () => {
      expect(
        readServiceEnv({ ...complete(), ...files, PUBLIC_FILES_BUCKET: files.FILES_BUCKET }, pem),
      ).toEqual({ ok: false });
    });
  });

  describe("JELLYCUBE settings", () => {
    const settings = {
      JELLYCUBE_API_URL: "https://jellycube.example.test",
      JELLYCUBE_HOST_ID: `hst_${"0a".repeat(8)}`,
      JELLYCUBE_KEY_ID: `hk_${"0b".repeat(8)}`,
      JELLYCUBE_KEY_SECRET: `hks_${"0c".repeat(32)}`,
      JELLYCUBE_TEMPLATE_ID: "template-1",
    };

    it("is read as one object when all five are set", () => {
      const read = readServiceEnv({ ...complete(), ...settings }, pem);
      expect(read.ok && read.env.JELLYCUBE).toEqual({
        apiUrl: settings.JELLYCUBE_API_URL,
        hostId: settings.JELLYCUBE_HOST_ID,
        keyId: settings.JELLYCUBE_KEY_ID,
        keySecret: settings.JELLYCUBE_KEY_SECRET,
        templateId: settings.JELLYCUBE_TEMPLATE_ID,
      });
    });

    it("is left out when none is set, or all are empty", () => {
      const empty = Object.fromEntries(Object.keys(settings).map((key) => [key, ""]));
      for (const source of [complete(), { ...complete(), ...empty }]) {
        const read = readServiceEnv(source, pem);
        expect(read.ok && !("JELLYCUBE" in read.env)).toBe(true);
      }
    });

    it.each(Object.entries(settings))(
      "stops the start with %s alone, or without it",
      (key, value) => {
        expect(readServiceEnv({ ...complete(), [key]: value }, pem)).toEqual({ ok: false });
        expect(readServiceEnv({ ...complete(), ...settings, [key]: "" }, pem)).toEqual({
          ok: false,
        });
      },
    );

    it.each([
      ["JELLYCUBE_API_URL", "http://jellycube.example.test"],
      ["JELLYCUBE_API_URL", "jellycube.example.test"],
      ["JELLYCUBE_API_URL", "https://user:pass@jellycube.example.test"],
      ["JELLYCUBE_API_URL", "https://jellycube.example.test?key=1"],
      ["JELLYCUBE_API_URL", "https://jellycube.example.test#key"],
      ["JELLYCUBE_HOST_ID", settings.JELLYCUBE_KEY_ID],
      ["JELLYCUBE_KEY_ID", settings.JELLYCUBE_HOST_ID],
      ["JELLYCUBE_KEY_SECRET", `${settings.JELLYCUBE_KEY_SECRET} `],
      ["JELLYCUBE_KEY_SECRET", settings.JELLYCUBE_KEY_SECRET.slice(0, -1)],
      ["JELLYCUBE_TEMPLATE_ID", "template 1"],
    ])("stops the start for a malformed %s (%s)", (key, value) => {
      expect(readServiceEnv({ ...complete(), ...settings, [key]: value }, pem)).toEqual({
        ok: false,
      });
    });
  });

  describe("APP_PASSKEY settings", () => {
    const fingerprint = Array.from({ length: 32 }, () => "AA").join(":");
    const other = Array.from({ length: 32 }, () => "0B").join(":");
    const settings = {
      APP_PASSKEY_IOS_APP_ID: "ABCDE12345.test.example.parishhub",
      APP_PASSKEY_ANDROID_PACKAGE: "test.example.parishhub",
      APP_PASSKEY_ANDROID_CERT_SHA256: fingerprint,
    };
    const zoned = { ...complete(), COMMUNITY_HOST_ZONE: "example.test" };

    it("is read as one object when all three are set", () => {
      const read = readServiceEnv(
        { ...zoned, ...settings, APP_PASSKEY_ANDROID_CERT_SHA256: `${fingerprint},${other}` },
        pem,
      );
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.env.APP_PASSKEY).toEqual({
          iosAppId: "ABCDE12345.test.example.parishhub",
          androidPackage: "test.example.parishhub",
          androidCertSha256: [fingerprint, other],
        });
      }
    });

    it("is left out when none is set, or all are empty", () => {
      const empty = Object.fromEntries(Object.keys(settings).map((key) => [key, ""]));
      for (const source of [zoned, { ...zoned, ...empty }, complete()]) {
        const read = readServiceEnv(source, pem);
        expect(read.ok).toBe(true);
        if (read.ok) {
          expect("APP_PASSKEY" in read.env).toBe(false);
        }
      }
    });

    it.each(Object.keys(settings))("stops the start when %s is missing", (key) => {
      expect(readServiceEnv({ ...zoned, ...settings, [key]: "" }, pem)).toEqual({ ok: false });
    });

    it.each(Object.entries(settings))("stops the start when only %s is set", (key, value) => {
      expect(readServiceEnv({ ...zoned, [key]: value }, pem)).toEqual({ ok: false });
    });

    it("stops the start when set without COMMUNITY_HOST_ZONE", () => {
      expect(readServiceEnv({ ...complete(), ...settings }, pem)).toEqual({ ok: false });
    });

    it("accepts five fingerprints", () => {
      const five = ["01", "02", "03", "04", "05"]
        .map((byte) => Array.from({ length: 32 }, () => byte).join(":"))
        .join(",");
      expect(
        readServiceEnv({ ...zoned, ...settings, APP_PASSKEY_ANDROID_CERT_SHA256: five }, pem).ok,
      ).toBe(true);
    });

    const six = ["01", "02", "03", "04", "05", "06"]
      .map((byte) => Array.from({ length: 32 }, () => byte).join(":"))
      .join(",");

    it.each([
      ["APP_PASSKEY_IOS_APP_ID", "test.example.parishhub"],
      ["APP_PASSKEY_IOS_APP_ID", "abcde12345.test.example.parishhub"],
      ["APP_PASSKEY_IOS_APP_ID", "ABCDE12345"],
      ["APP_PASSKEY_IOS_APP_ID", "ABCDE12345.test example"],
      ["APP_PASSKEY_IOS_APP_ID", "ABCDE12345.test..example"],
      ["APP_PASSKEY_ANDROID_PACKAGE", "parishhub"],
      ["APP_PASSKEY_ANDROID_PACKAGE", "test.example.parish-hub"],
      ["APP_PASSKEY_ANDROID_PACKAGE", "test.1example"],
      ["APP_PASSKEY_ANDROID_PACKAGE", "test.example."],
      ["APP_PASSKEY_ANDROID_CERT_SHA256", fingerprint.toLowerCase()],
      ["APP_PASSKEY_ANDROID_CERT_SHA256", fingerprint.replaceAll(":", "")],
      ["APP_PASSKEY_ANDROID_CERT_SHA256", fingerprint.slice(3)],
      ["APP_PASSKEY_ANDROID_CERT_SHA256", `${fingerprint}:AA`],
      ["APP_PASSKEY_ANDROID_CERT_SHA256", `${fingerprint},`],
      ["APP_PASSKEY_ANDROID_CERT_SHA256", `${fingerprint}, ${other}`],
      ["APP_PASSKEY_ANDROID_CERT_SHA256", `${fingerprint},${fingerprint}`],
      ["APP_PASSKEY_ANDROID_CERT_SHA256", six],
    ])("stops the start for a malformed %s (%s)", (key, value) => {
      expect(readServiceEnv({ ...zoned, ...settings, [key]: value }, pem)).toEqual({ ok: false });
    });

    it.each(["ADMIN_ORIGIN", "OPS_HOSTNAME"])(
      "keeps the apex, the passkey's domain, apart from the %s host",
      (key) => {
        const value = key === "ADMIN_ORIGIN" ? "https://example.test" : "example.test";
        expect(readServiceEnv({ ...zoned, ...settings, [key]: value }, pem)).toEqual({
          ok: false,
        });
      },
    );
  });

  describe("TURNSTILE_SITE_KEY", () => {
    it("is read when set, and is a public value, not a secret", () => {
      const read = readServiceEnv(
        { ...complete(), TURNSTILE_SITE_KEY: "1x00000000000000000000AA" },
        pem,
      );
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.env.TURNSTILE_SITE_KEY).toBe("1x00000000000000000000AA");
      }
    });

    it("is left undefined when unset or empty", () => {
      for (const value of [undefined, ""]) {
        const read = readServiceEnv(
          value === undefined ? complete() : { ...complete(), TURNSTILE_SITE_KEY: value },
          pem,
        );
        expect(read.ok).toBe(true);
        if (read.ok) {
          expect("TURNSTILE_SITE_KEY" in read.env).toBe(false);
        }
      }
    });

    it("accepts letters, digits, underscore and hyphen up to 64 characters", () => {
      for (const value of ["a", "0x4AAAAAAA_b-c", "k".repeat(64)]) {
        const read = readServiceEnv({ ...complete(), TURNSTILE_SITE_KEY: value }, pem);
        expect(read.ok, value).toBe(true);
      }
    });

    it("is refused at start-up with any other character, or over 64 characters", () => {
      for (const value of [
        "bad key<script>",
        "key with space",
        "   ",
        "key.dot",
        "key/slash",
        "key'quote",
        'key"quote',
        "k".repeat(65),
      ]) {
        expect(readServiceEnv({ ...complete(), TURNSTILE_SITE_KEY: value }, pem), value).toEqual({
          ok: false,
        });
      }
    });
  });

  describe("PROOF_INBOX_DOMAIN", () => {
    const domain = "inbox.staging.example.test";

    it("is read on staging", () => {
      const read = readServiceEnv({ ...complete(), PROOF_INBOX_DOMAIN: domain }, pem);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.env.PROOF_INBOX_DOMAIN).toBe(domain);
      }
    });

    it("is undefined when unset on staging", () => {
      const read = readServiceEnv(complete(), pem);
      expect(read.ok).toBe(true);
      if (read.ok) {
        expect(read.env.PROOF_INBOX_DOMAIN).toBeUndefined();
      }
    });

    it("is refused in prod", () => {
      expect(
        readServiceEnv(
          { ...complete(), COMMUNITY_HUB_ENVIRONMENT: "prod", PROOF_INBOX_DOMAIN: domain },
          pem,
        ),
      ).toEqual({ ok: false });
    });

    it.each([
      "Inbox.staging.example.test",
      "inbox.Staging.example.test",
      "mail.staging.example.test",
      "inbox.staging.example.test.",
      "https://inbox.staging.example.test",
      "inbox.example",
      "inbox.",
    ])("fails startup for the value %s", (value) => {
      expect(readServiceEnv({ ...complete(), PROOF_INBOX_DOMAIN: value }, pem)).toEqual({
        ok: false,
      });
    });
  });
});

describe("SUPPORT_REQUESTS_ENABLED", () => {
  it("is off when it is not set", () => {
    const read = readServiceEnv(complete(), pem);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.env.SUPPORT_REQUESTS_ENABLED).toBe(false);
    }
  });

  it("is on only for the exact text true", () => {
    const read = readServiceEnv({ ...complete(), SUPPORT_REQUESTS_ENABLED: "true" }, pem);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.env.SUPPORT_REQUESTS_ENABLED).toBe(true);
    }
  });

  it("pin 47: missing, empty, false, TRUE, 1, yes and a bad value are all off and startup still succeeds", () => {
    for (const value of [
      "",
      "false",
      "FALSE",
      "TRUE",
      "True",
      "1",
      "0",
      "yes",
      "on",
      " true",
      "true ",
      "garbage",
    ]) {
      const read = readServiceEnv({ ...complete(), SUPPORT_REQUESTS_ENABLED: value }, pem);
      expect(read.ok, `value ${JSON.stringify(value)} must not stop startup`).toBe(true);
      if (read.ok) {
        expect(read.env.SUPPORT_REQUESTS_ENABLED, `value ${JSON.stringify(value)}`).toBe(false);
      }
    }
    const missing = readServiceEnv(complete(), pem);
    expect(missing.ok && missing.env.SUPPORT_REQUESTS_ENABLED).toBe(false);
  });
});

describe("PUBLIC_RATE_LIMIT_KEY", () => {
  const key = (bytes: number) => Buffer.alloc(bytes, 7).toString("base64");

  it("pin 30: a missing key leaves the property out and startup still succeeds", () => {
    const read = readServiceEnv(complete(), pem);
    expect(read.ok).toBe(true);
    expect(read.ok && "PUBLIC_RATE_LIMIT_KEY" in read.env).toBe(false);
  });

  it("pin 30: a key of 32 decoded bytes is kept, one of 31 is treated as absent", () => {
    const good = readServiceEnv({ ...complete(), PUBLIC_RATE_LIMIT_KEY: key(32) }, pem);
    expect(good.ok && good.env.PUBLIC_RATE_LIMIT_KEY?.length).toBe(32);
    const short = readServiceEnv({ ...complete(), PUBLIC_RATE_LIMIT_KEY: key(31) }, pem);
    expect(short.ok).toBe(true);
    expect(short.ok && "PUBLIC_RATE_LIMIT_KEY" in short.env).toBe(false);
  });

  it("pin 30: an empty value, text that is not base64 and a 32-character plain string are absent", () => {
    for (const value of ["", "not base64!", "%%%%", "short", "a".repeat(32)]) {
      const read = readServiceEnv({ ...complete(), PUBLIC_RATE_LIMIT_KEY: value }, pem);
      expect(read.ok, JSON.stringify(value)).toBe(true);
      expect(read.ok && "PUBLIC_RATE_LIMIT_KEY" in read.env, JSON.stringify(value)).toBe(false);
    }
  });

  it("decodes standard and url-safe base64 to the same bytes", () => {
    const raw = Buffer.from(Array.from({ length: 40 }, (_, i) => 250 - i));
    const standard = raw.toString("base64");
    const urlSafe = raw.toString("base64url");
    expect(Buffer.from(decodePublicRateLimitKey(standard) ?? []).equals(raw)).toBe(true);
    expect(Buffer.from(decodePublicRateLimitKey(urlSafe) ?? []).equals(raw)).toBe(true);
  });
});

describe("FORM_MAIL_ENABLED", () => {
  it("is on only for the exact text true", () => {
    for (const value of ["", "false", "TRUE", "1", "yes", " true", "true "]) {
      const read = readServiceEnv({ ...complete(), FORM_MAIL_ENABLED: value }, pem);
      expect(read.ok && read.env.FORM_MAIL_ENABLED, JSON.stringify(value)).toBe(false);
    }
    expect(readServiceEnv(complete(), pem).ok && readServiceEnv(complete(), pem)).toMatchObject({
      env: { FORM_MAIL_ENABLED: false },
    });
    const on = readServiceEnv({ ...complete(), FORM_MAIL_ENABLED: "true" }, pem);
    expect(on.ok && on.env.FORM_MAIL_ENABLED).toBe(true);
  });
});

describe("RECORD_REMINDERS_ENABLED", () => {
  it("is off when it is not set, and on only for the exact text true", () => {
    const unset = readServiceEnv(complete(), pem);
    expect(unset.ok && unset.env.RECORD_REMINDERS_ENABLED).toBe(false);
    for (const value of ["", "false", "TRUE", "1", "yes", " true", "true "]) {
      const read = readServiceEnv({ ...complete(), RECORD_REMINDERS_ENABLED: value }, pem);
      expect(read.ok && read.env.RECORD_REMINDERS_ENABLED, JSON.stringify(value)).toBe(false);
    }
    const on = readServiceEnv({ ...complete(), RECORD_REMINDERS_ENABLED: "true" }, pem);
    expect(on.ok && on.env.RECORD_REMINDERS_ENABLED).toBe(true);
  });
});

describe("VOLUNTEER_REMINDERS_ENABLED", () => {
  it("is off when it is not set, and on only for the exact text true", () => {
    const unset = readServiceEnv(complete(), pem);
    expect(unset.ok && unset.env.VOLUNTEER_REMINDERS_ENABLED).toBe(false);
    for (const value of ["", "false", "TRUE", "1", "yes", " true", "true "]) {
      const read = readServiceEnv({ ...complete(), VOLUNTEER_REMINDERS_ENABLED: value }, pem);
      expect(read.ok && read.env.VOLUNTEER_REMINDERS_ENABLED, JSON.stringify(value)).toBe(false);
    }
    const on = readServiceEnv({ ...complete(), VOLUNTEER_REMINDERS_ENABLED: "true" }, pem);
    expect(on.ok && on.env.VOLUNTEER_REMINDERS_ENABLED).toBe(true);
  });
});

describe("FORM_UPLOADS_ENABLED", () => {
  it("FU-25 defaults off when it is not set, and is on only for the exact text true", () => {
    const unset = readServiceEnv(complete(), pem);
    expect(unset.ok && unset.env.FORM_UPLOADS_ENABLED).toBe(false);
    for (const value of ["", "false", "TRUE", "1", "yes", " true", "true "]) {
      const read = readServiceEnv({ ...complete(), FORM_UPLOADS_ENABLED: value }, pem);
      expect(read.ok && read.env.FORM_UPLOADS_ENABLED, JSON.stringify(value)).toBe(false);
    }
    const on = readServiceEnv({ ...complete(), FORM_UPLOADS_ENABLED: "true" }, pem);
    expect(on.ok && on.env.FORM_UPLOADS_ENABLED).toBe(true);
  });
});

const withMail = {
  MAIL_FROM_ADDRESS: "no-reply@mail.example.test",
  SES_CONFIGURATION_SET: "community-hub-test",
};

describe("BROADCAST_MAIL_ENABLED", () => {
  it("is on only for the exact text true", () => {
    for (const value of ["", "false", "TRUE", "1", "yes", " true", "true "]) {
      const read = readServiceEnv(
        { ...complete(), ...withMail, BROADCAST_MAIL_ENABLED: value },
        pem,
      );
      expect(read.ok && read.env.BROADCAST_MAIL_ENABLED, JSON.stringify(value)).toBe(false);
    }
    const unset = readServiceEnv(complete(), pem);
    expect(unset.ok && unset.env.BROADCAST_MAIL_ENABLED).toBe(false);
    const on = readServiceEnv({ ...complete(), ...withMail, BROADCAST_MAIL_ENABLED: "true" }, pem);
    expect(on.ok && on.env.BROADCAST_MAIL_ENABLED).toBe(true);
  });

  it("stops the service when it is on without the mail settings", () => {
    expect(readServiceEnv({ ...complete(), BROADCAST_MAIL_ENABLED: "true" }, pem)).toEqual({
      ok: false,
    });
  });
});

describe("BULK_MAIL_PER_SECOND", () => {
  it("is 1 when it is not set", () => {
    const read = readServiceEnv(complete(), pem);
    expect(read.ok && read.env.BULK_MAIL_PER_SECOND).toBe(1);
  });

  it("is a whole number from 1 to 50", () => {
    for (const value of [1, 14, 50]) {
      const read = readServiceEnv({ ...complete(), BULK_MAIL_PER_SECOND: String(value) }, pem);
      expect(read.ok && read.env.BULK_MAIL_PER_SECOND).toBe(value);
    }
    for (const value of ["0", "51", "-1", "1.5", "1e1", " 5", "five"]) {
      expect(
        readServiceEnv({ ...complete(), BULK_MAIL_PER_SECOND: value }, pem),
        JSON.stringify(value),
      ).toEqual({ ok: false });
    }
  });
});

describe("MEMBERSHIP_EMAILS_ENABLED", () => {
  it("is off when it is not set, and on only for the exact text true", () => {
    const unset = readServiceEnv(complete(), pem);
    expect(unset.ok && unset.env.MEMBERSHIP_EMAILS_ENABLED).toBe(false);
    for (const value of ["", "false", "TRUE", "1", "yes", " true", "true "]) {
      const read = readServiceEnv({ ...complete(), MEMBERSHIP_EMAILS_ENABLED: value }, pem);
      expect(read.ok && read.env.MEMBERSHIP_EMAILS_ENABLED, JSON.stringify(value)).toBe(false);
    }
    const on = readServiceEnv({ ...complete(), MEMBERSHIP_EMAILS_ENABLED: "true" }, pem);
    expect(on.ok && on.env.MEMBERSHIP_EMAILS_ENABLED).toBe(true);
  });
});

describe("MEMBERSHIP_PAYMENTS_ENABLED", () => {
  it("is off when it is not set, and on only for the exact text true", () => {
    const unset = readServiceEnv(complete(), pem);
    expect(unset.ok && unset.env.MEMBERSHIP_PAYMENTS_ENABLED).toBe(false);
    for (const value of ["", "false", "TRUE", "1", "yes", " true", "true "]) {
      const read = readServiceEnv({ ...complete(), MEMBERSHIP_PAYMENTS_ENABLED: value }, pem);
      expect(read.ok && read.env.MEMBERSHIP_PAYMENTS_ENABLED, JSON.stringify(value)).toBe(false);
    }
    const on = readServiceEnv({ ...complete(), MEMBERSHIP_PAYMENTS_ENABLED: "true" }, pem);
    expect(on.ok && on.env.MEMBERSHIP_PAYMENTS_ENABLED).toBe(true);
  });
});

describe("SHOP_EMAILS_ENABLED", () => {
  it("is off when it is not set, and on only for the exact text true", () => {
    const unset = readServiceEnv(complete(), pem);
    expect(unset.ok && unset.env.SHOP_EMAILS_ENABLED).toBe(false);
    for (const value of ["", "false", "TRUE", "1", "yes", " true", "true "]) {
      const read = readServiceEnv({ ...complete(), SHOP_EMAILS_ENABLED: value }, pem);
      expect(read.ok && read.env.SHOP_EMAILS_ENABLED, JSON.stringify(value)).toBe(false);
    }
    const on = readServiceEnv({ ...complete(), SHOP_EMAILS_ENABLED: "true" }, pem);
    expect(on.ok && on.env.SHOP_EMAILS_ENABLED).toBe(true);
  });
});

describe("SHOP_PAYMENTS_ENABLED", () => {
  it("is off when it is not set, and on only for the exact text true", () => {
    const unset = readServiceEnv(complete(), pem);
    expect(unset.ok && unset.env.SHOP_PAYMENTS_ENABLED).toBe(false);
    for (const value of ["", "false", "TRUE", "1", "yes", " true", "true "]) {
      const read = readServiceEnv({ ...complete(), SHOP_PAYMENTS_ENABLED: value }, pem);
      expect(read.ok && read.env.SHOP_PAYMENTS_ENABLED, JSON.stringify(value)).toBe(false);
    }
    const on = readServiceEnv({ ...complete(), SHOP_PAYMENTS_ENABLED: "true" }, pem);
    expect(on.ok && on.env.SHOP_PAYMENTS_ENABLED).toBe(true);
  });
});
