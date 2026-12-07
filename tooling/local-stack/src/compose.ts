import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { RehearsalCerts } from "./certs.js";
import { LocalStackError } from "./errors.js";

const DIR = path.dirname(fileURLToPath(import.meta.url));
export const COMPOSE_FILE = path.join(DIR, "../compose/compose.yml");

/**
 * The host port of the rehearsal Postgres. Not 5432 or 6432: those belong to
 * the integration-test database and its pooler (packages/db/test).
 */
export const DEFAULT_POSTGRES_PORT = 54329;

export type LocalPostgres = {
  project: string;
  host: "127.0.0.1";
  port: number;
  user: string;
  password: string;
  database: string;
  /** Takes the container and its volume down. Safe to call twice. */
  stop(): Promise<void>;
};

export function dockerAvailable(command = "docker"): boolean {
  try {
    execFileSync(command, ["info"], { stdio: "ignore", timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}

/** Resolves if nothing is listening on this loopback port. */
export function assertPortFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", () =>
      reject(new LocalStackError("port-busy", `port ${port} is already in use`, port)),
    );
    probe.listen(port, "127.0.0.1", () => {
      probe.close(() => resolve());
    });
  });
}

function compose(
  dockerCommand: string,
  project: string,
  args: string[],
  env: Record<string, string>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      dockerCommand,
      ["compose", "-p", project, "-f", COMPOSE_FILE, ...args],
      { env: { ...process.env, ...env }, timeout: 240_000, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stderr }));
        } else {
          resolve(stdout);
        }
      },
    );
  });
}

/**
 * Starts the rehearsal Postgres 17 with TLS from this rehearsal's CA, on
 * loopback only, in its own compose project. It never touches the
 * integration-test database. If Docker is not running it throws a typed
 * `docker` error; if the port is taken, `port-busy`.
 */
export async function startPostgres(options: {
  certs: Pick<RehearsalCerts, "postgres">;
  port?: number;
  dockerCommand?: string;
}): Promise<LocalPostgres> {
  const dockerCommand = options.dockerCommand ?? "docker";
  const port = options.port ?? DEFAULT_POSTGRES_PORT;
  if (!dockerAvailable(dockerCommand)) {
    throw new LocalStackError("docker", "docker is not installed or not running");
  }
  await assertPortFree(port);

  const project = `ch-local-stack-${randomBytes(4).toString("hex")}`;
  const password = randomBytes(18).toString("base64url");
  const env = {
    LOCAL_STACK_PG_PASSWORD: password,
    LOCAL_STACK_PG_PORT: String(port),
    LOCAL_STACK_PG_CERT_DIR: options.certs.postgres.dir,
  };
  let stopped = false;
  const stop = async () => {
    if (stopped) {
      return;
    }
    stopped = true;
    await compose(
      dockerCommand,
      project,
      ["down", "--volumes", "--remove-orphans", "--timeout", "5"],
      env,
    ).catch(() => undefined);
  };

  try {
    await compose(dockerCommand, project, ["up", "--detach", "--wait"], env);
  } catch (error) {
    await stop();
    throw error;
  }
  return { project, host: "127.0.0.1", port, user: "hub", password, database: "hub", stop };
}
