import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { LocalStackError } from "./errors.js";

/** The names the local proxy serves. Every one ends in `.localhost`. */
export const PROXY_NAMES = [
  "admin.localhost",
  "api.localhost",
  "auth.localhost",
  "webhooks.localhost",
  "ops.localhost",
  "checkout.localhost",
  "giving.localhost",
] as const;

export type ProxyName = (typeof PROXY_NAMES)[number];

/** One or more DNS labels, then `.localhost`. Nothing else. */
export const LOCALHOST_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+localhost$/;

/**
 * The zone the local rehearsal runs in. Two labels before `.localhost`, so that the inbox domain
 * has the shape the API requires of `PROOF_INBOX_DOMAIN` (`inbox.` and at least two labels).
 * Parish addresses are `{slug}.` this zone, as on the gateway.
 */
export const LOCAL_PROOF_ZONE = "proof.localhost";

/** The one certificate for every parish address: the wildcard, one label deep. */
export const PARISH_CERT_NAME = `*.${LOCAL_PROOF_ZONE}` as const;

export type ServerCertificate = { cert: string; key: string };

export type RehearsalCerts = {
  /** The 0700 temp folder that holds everything below. */
  dir: string;
  caCertPath: string;
  caCertPem: string;
  /** One certificate and key (PEM) for each proxy name, and one for the parish addresses. */
  servers: Record<ProxyName | typeof PARISH_CERT_NAME, ServerCertificate>;
  /** The Postgres certificate, in its own 0700 folder so only it is mounted into the container. */
  postgres: { dir: string; certPath: string; keyPath: string };
  /** Removes the folder. Safe to call twice. */
  dispose(): void;
};

export type OpensslRunner = (args: string[], cwd: string) => void;

const defaultRunner: OpensslRunner = (args, cwd) => {
  execFileSync("openssl", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
};

export function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function missingOpenssl(): LocalStackError {
  return new LocalStackError("openssl", "openssl is not installed or not on PATH");
}

/**
 * Makes a CA and the server certificates for one rehearsal, with the `openssl`
 * CLI, in a fresh 0700 folder under the system temp directory (never in the
 * repo). Every file is 0600. The caller calls `dispose()` when the rehearsal
 * ends.
 */
export function createRehearsalCerts(options: { run?: OpensslRunner } = {}): RehearsalCerts {
  const run = options.run ?? defaultRunner;
  const dir = mkdtempSync(path.join(tmpdir(), "ch-local-stack-"));
  const dispose = () => {
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    chmodSync(dir, 0o700);
    const pgDir = path.join(dir, "postgres");
    mkdirSync(pgDir, { mode: 0o700 });
    chmodSync(pgDir, 0o700);

    const openssl = (args: string[]) => {
      try {
        run(args, dir);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw missingOpenssl();
        }
        throw error;
      }
    };
    const private600 = (...files: string[]) => {
      for (const file of files) {
        chmodSync(path.join(dir, file), 0o600);
      }
    };

    openssl([
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "ca.key",
      "-out",
      "ca.crt",
      "-subj",
      "/CN=Community Hub local rehearsal CA",
      "-days",
      "3",
    ]);
    private600("ca.key", "ca.crt");

    const issue = (stem: string, commonName: string, san: string) => {
      writeFileSync(
        path.join(dir, `${stem}.cnf`),
        `subjectAltName=${san}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`,
        { mode: 0o600 },
      );
      openssl([
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        `${stem}.key`,
        "-out",
        `${stem}.csr`,
        "-subj",
        `/CN=${commonName}`,
      ]);
      openssl([
        "x509",
        "-req",
        "-in",
        `${stem}.csr`,
        "-CA",
        "ca.crt",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-out",
        `${stem}.crt`,
        "-days",
        "3",
        "-extfile",
        `${stem}.cnf`,
      ]);
      private600(`${stem}.key`, `${stem}.crt`, `${stem}.csr`, `${stem}.cnf`);
    };

    for (const name of PROXY_NAMES) {
      issue(name, name, `DNS:${name}`);
    }
    // The file stem has no `*`.
    issue("parish", PARISH_CERT_NAME, `DNS:${PARISH_CERT_NAME}`);
    issue("postgres", "localhost", "DNS:localhost,DNS:db.localhost,IP:127.0.0.1");
    private600("ca.srl");

    // The container reads server.crt and server.key from its mount.
    const pgCert = path.join(pgDir, "server.crt");
    const pgKey = path.join(pgDir, "server.key");
    writeFileSync(pgCert, readFileSync(path.join(dir, "postgres.crt")), { mode: 0o600 });
    writeFileSync(pgKey, readFileSync(path.join(dir, "postgres.key")), { mode: 0o600 });
    chmodSync(pgCert, 0o600);
    chmodSync(pgKey, 0o600);

    const served = (stem: string): ServerCertificate => ({
      cert: readFileSync(path.join(dir, `${stem}.crt`), "utf8"),
      key: readFileSync(path.join(dir, `${stem}.key`), "utf8"),
    });
    const servers = {
      ...(Object.fromEntries(PROXY_NAMES.map((name) => [name, served(name)])) as Record<
        ProxyName,
        ServerCertificate
      >),
      [PARISH_CERT_NAME]: served("parish"),
    };

    return {
      dir,
      caCertPath: path.join(dir, "ca.crt"),
      caCertPem: readFileSync(path.join(dir, "ca.crt"), "utf8"),
      servers,
      postgres: {
        dir: pgDir,
        certPath: path.join(dir, "postgres.crt"),
        keyPath: path.join(dir, "postgres.key"),
      },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
