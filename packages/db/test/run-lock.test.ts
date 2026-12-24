import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";

import { describe, expect, it } from "vitest";

import { acquireRunLock } from "./run-lock.js";

// Never the real port: the run that executes this file is holding it.
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("test database run lock", () => {
  it("makes a second holder wait, says so once, then lets it in", async () => {
    const port = await freePort();
    const messages: string[] = [];
    const releaseFirst = await acquireRunLock({ port });
    let secondHolds = false;
    const second = acquireRunLock({ port, retryMs: 10, log: (m) => messages.push(m) }).then(
      (release) => {
        secondHolds = true;
        return release;
      },
    );

    await pause(100);
    expect(secondHolds).toBe(false);
    await releaseFirst();
    await (
      await second
    )();
    expect(messages).toEqual([
      "Another test run is using the test database; waiting for it to finish.",
    ]);
  });

  it("is freed when the holding process is killed", async () => {
    const port = await freePort();
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `require("node:net").createServer().listen(${port}, "127.0.0.1", () => console.log("held"))`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      await once(holder.stdout, "data");
      await expect(
        acquireRunLock({ port, timeoutMs: 50, retryMs: 10, log: () => {} }),
      ).rejects.toThrow("waiting for another test run");

      holder.kill("SIGKILL");
      const release = await acquireRunLock({ port, timeoutMs: 5000, retryMs: 10, log: () => {} });
      await release();
    } finally {
      holder.kill("SIGKILL");
    }
  });

  it("gives up with a clear message at the time limit", async () => {
    const port = await freePort();
    const release = await acquireRunLock({ port });
    try {
      await expect(
        acquireRunLock({ port, timeoutMs: 60, retryMs: 10, log: () => {} }),
      ).rejects.toThrow(
        `gave up after 0.001 minutes waiting for another test run to release the test database (lock: 127.0.0.1:${port})`,
      );
    } finally {
      await release();
    }
  });
});
