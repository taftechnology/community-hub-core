import net from "node:net";

/**
 * One test run on a machine may use the test database at a time: every worktree shares one compose
 * project, the same ports and the same superuser password. The lock is a listening socket, so the
 * operating system releases it when the holding process dies.
 */
export const RUN_LOCK_PORT = 24329;

const WAIT_LIMIT_MS = 30 * 60 * 1000;
const RETRY_MS = 1000;

export type RunLockOptions = {
  port?: number;
  timeoutMs?: number;
  retryMs?: number;
  log?: (message: string) => void;
};

function tryListen(port: number): Promise<net.Server | null> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        resolve(null);
      } else {
        reject(error);
      }
    });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.unref();
      resolve(server);
    });
  });
}

/** Waits for the lock and returns the function that releases it. */
export async function acquireRunLock(options: RunLockOptions = {}): Promise<() => Promise<void>> {
  const {
    port = RUN_LOCK_PORT,
    timeoutMs = WAIT_LIMIT_MS,
    retryMs = RETRY_MS,
    log = console.log,
  } = options;
  const deadline = Date.now() + timeoutMs;
  let told = false;
  for (;;) {
    const server = await tryListen(port);
    if (server !== null) {
      return () => new Promise((resolve) => server.close(() => resolve()));
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `gave up after ${timeoutMs / 60_000} minutes waiting for another test run to release ` +
          `the test database (lock: 127.0.0.1:${port})`,
      );
    }
    if (!told) {
      told = true;
      log("Another test run is using the test database; waiting for it to finish.");
    }
    await new Promise((resolve) => setTimeout(resolve, retryMs));
  }
}
