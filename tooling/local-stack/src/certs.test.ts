import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  createRehearsalCerts,
  hasOpenssl,
  PARISH_CERT_NAME,
  PROXY_NAMES,
  type OpensslRunner,
} from "./certs.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const openssl = hasOpenssl();
if (!openssl) {
  console.warn("openssl is not installed: skipping the certificate tests that need it.");
}

describe("certificates", () => {
  it("reports a missing openssl as a typed error the CLI maps to `openssl`", () => {
    const missing: OpensslRunner = () => {
      throw Object.assign(new Error("spawn openssl ENOENT"), { code: "ENOENT" });
    };
    expect(() => createRehearsalCerts({ run: missing })).toThrowError(
      expect.objectContaining({ name: "LocalStackError", code: "openssl" }),
    );
  });

  it("names the seven host names", () => {
    expect(PROXY_NAMES).toEqual([
      "admin.localhost",
      "api.localhost",
      "auth.localhost",
      "webhooks.localhost",
      "ops.localhost",
      "checkout.localhost",
      "giving.localhost",
    ]);
  });

  it.skipIf(!openssl)(
    "makes a 0700 folder outside the repo, 0600 files, removed at dispose",
    () => {
      const certs = createRehearsalCerts();
      try {
        expect(path.relative(REPO_ROOT, certs.dir).startsWith("..")).toBe(true);
        expect(statSync(certs.dir).mode & 0o777).toBe(0o700);
        const files: string[] = [];
        const walk = (dir: string) => {
          for (const entry of readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              expect(statSync(full).mode & 0o777).toBe(0o700);
              walk(full);
            } else {
              files.push(full);
            }
          }
        };
        walk(certs.dir);
        expect(files.length).toBeGreaterThanOrEqual(2 + PROXY_NAMES.length * 2);
        for (const file of files) {
          expect(statSync(file).mode & 0o777, file).toBe(0o600);
        }
      } finally {
        certs.dispose();
      }
      expect(existsSync(certs.dir)).toBe(false);
      certs.dispose();
    },
  );

  it.skipIf(!openssl)("signs every server certificate with the rehearsal CA and names it", () => {
    const certs = createRehearsalCerts();
    try {
      for (const name of [...PROXY_NAMES, "postgres"] as const) {
        const certPath =
          name === "postgres" ? certs.postgres.certPath : path.join(certs.dir, `${name}.crt`);
        execFileSync("openssl", ["verify", "-CAfile", certs.caCertPath, certPath], {
          stdio: "pipe",
        });
        const text = execFileSync("openssl", ["x509", "-in", certPath, "-noout", "-text"], {
          encoding: "utf8",
        });
        expect(text).toContain(name === "postgres" ? "DNS:localhost" : `DNS:${name}`);
      }
    } finally {
      certs.dispose();
    }
  });

  it.skipIf(!openssl)("makes a wildcard certificate for the parish addresses of the zone", () => {
    const certs = createRehearsalCerts();
    try {
      const certPath = path.join(certs.dir, "parish.crt");
      execFileSync("openssl", ["verify", "-CAfile", certs.caCertPath, certPath], { stdio: "pipe" });
      const served = new X509Certificate(certs.servers[PARISH_CERT_NAME].cert);
      expect(served.subjectAltName).toBe("DNS:*.proof.localhost");
      expect(served.checkHost("st-marys.proof.localhost")).toBeDefined();
      expect(served.checkHost("a.st-marys.proof.localhost")).toBeUndefined();
    } finally {
      certs.dispose();
    }
  });

  it.skipIf(!openssl)("makes a new CA each rehearsal", () => {
    const a = createRehearsalCerts();
    const b = createRehearsalCerts();
    try {
      expect(a.caCertPem).not.toEqual(b.caCertPem);
      expect(a.dir).not.toEqual(b.dir);
    } finally {
      a.dispose();
      b.dispose();
    }
  });
});
