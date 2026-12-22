import { afterEach, describe, expect, it, vi } from "vitest";

import type { ServiceEnv } from "../env.js";
import type { MemberHandlers } from "../member-routes.js";
import { startServer } from "../server.js";
import { PASSKEY_BODY_MAX_BYTES, compatSecondStepRoutes } from "./second-step-routes.js";

// The body limit of the two passkey answers, through the real server. No database: the community
// lookup and the handlers are stand-ins.

const PORT = 18_731;
const servers: ReturnType<typeof startServer>[] = [];

describe("the passkey calls' body limit", () => {
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
    );
  });

  it("takes a set-up or confirm body of 8 KiB and refuses one over 16 KiB with 413", async () => {
    const handled = vi.fn(() => Promise.resolve({ kind: "not_confirmed" as const }));
    const handlers = {
      secondStepSetUp: handled,
      secondStepConfirm: handled,
    } as unknown as MemberHandlers;
    const routes = compatSecondStepRoutes(
      {
        communityHostZone: "example.test",
        checkout: () =>
          Promise.resolve({ id: "11111111-1111-4111-8111-111111111111", slug: "stmary" } as never),
        log: () => undefined,
      },
      handlers,
    );
    expect(PASSKEY_BODY_MAX_BYTES).toBe(16_384);

    const env = {
      PORT,
      API_HOSTNAME: "au.api.example.test",
      AUTH_HOSTNAME: "auth.au.example.test",
      WEBHOOKS_HOSTNAME: "webhooks.au.example.test",
      OPS_HOSTNAME: "ops.au.example.test",
      COMMUNITY_HOST_ZONE: "example.test",
    } as unknown as ServiceEnv;
    const server = startServer({ env, routes, signals: { on: () => undefined } });
    servers.push(server);
    await new Promise((resolve) => server.once("listening", resolve));

    const post = (path: string, size: number) =>
      fetch(`http://127.0.0.1:${PORT}${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-community-hub-hostname": "stmary.example.test",
        },
        body: "a".repeat(size),
      });

    for (const path of [
      "/api/mobile-app/second-step/set-up",
      "/api/v1/mobile-app/second-step/confirm",
    ]) {
      const accepted = await post(path, 8_192);
      expect(accepted.status, path).toBe(422);
      expect(accepted.headers.get("cache-control")).toBe("no-store");
      const over = await post(path, PASSKEY_BODY_MAX_BYTES + 1);
      expect(over.status, path).toBe(413);
      expect(over.headers.get("cache-control")).toBe("no-store");
    }
    expect(handled).toHaveBeenCalledTimes(2);
  });
});
