import { readFileSync } from "node:fs";
import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createRehearsalCerts, hasOpenssl, type RehearsalCerts } from "./certs.js";
import {
  DEFAULT_POSTGRES_PORT,
  dockerAvailable,
  startPostgres,
  type LocalPostgres,
} from "./compose.js";
import { LocalStackError } from "./errors.js";

const docker = dockerAvailable();
if (!docker) {
  console.warn("docker is not running: skipping the TLS Postgres test.");
}

describe("the compose file", () => {
  it("publishes every port on loopback only", () => {
    const text = readFileSync(new URL("../compose/compose.yml", import.meta.url), "utf8");
    // Every `- "host:port:port"` entry under a `ports:` key, with no YAML parser.
    const published = [...text.matchAll(/^\s+-\s+"([^"]*:\d+)"\s*$/gm)].map((m) => m[1] ?? "");
    expect(published.length).toBeGreaterThan(0);
    for (const entry of published) {
      expect(entry.startsWith("127.0.0.1:"), entry).toBe(true);
    }
  });
});

describe("compose helpers", () => {
  it("uses neither 5432 nor 6432 by default", () => {
    expect([5432, 6432]).not.toContain(DEFAULT_POSTGRES_PORT);
    expect(DEFAULT_POSTGRES_PORT).toBe(54329);
  });

  it("reports docker down as a typed error", async () => {
    const certs = { postgres: { dir: "/nonexistent" } } as unknown as RehearsalCerts;
    await expect(
      startPostgres({ certs, dockerCommand: "docker-that-does-not-exist" }),
    ).rejects.toMatchObject({ name: "LocalStackError", code: "docker" });
    expect(new LocalStackError("docker", "x").code).toBe("docker");
  });
});

describe.skipIf(!docker || !hasOpenssl())("TLS Postgres (docker)", () => {
  let certs: RehearsalCerts;
  let pg: LocalPostgres;

  beforeAll(async () => {
    certs = createRehearsalCerts();
    pg = await startPostgres({ certs, port: 54339 });
  });

  afterAll(async () => {
    await pg?.stop();
    certs?.dispose();
  });

  it("is on loopback, on its own port, and offers TLS signed by the rehearsal CA", async () => {
    expect(pg.port).toBe(54339);
    const socket = netConnect({ host: "127.0.0.1", port: pg.port });
    const answer = await new Promise<string>((resolve, reject) => {
      socket.once("error", reject);
      socket.once("connect", () => socket.write(Buffer.from([0, 0, 0, 8, 4, 210, 22, 47])));
      socket.once("data", (data) => resolve(data.toString("latin1")));
    });
    expect(answer).toBe("S");
    const secure = tlsConnect({ socket, ca: certs.caCertPem, servername: "localhost" });
    await new Promise<void>((resolve, reject) => {
      secure.once("secureConnect", resolve);
      secure.once("error", reject);
    });
    expect(secure.authorized).toBe(true);
    secure.destroy();
  });

  it("stops and frees the port", async () => {
    await pg.stop();
    await expect(
      new Promise((resolve, reject) => {
        const s = netConnect({ host: "127.0.0.1", port: pg.port });
        s.once("connect", () => resolve("open"));
        s.once("error", reject);
      }),
    ).rejects.toThrow();
  });
});
