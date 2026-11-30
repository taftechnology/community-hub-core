import type { ApiClient, ApiResult } from "./api.js";
import type { LockLike } from "./deps.js";

export type SessionResult = ApiResult | { kind: "ended" };

export type SessionClient = {
  authedGet(path: string): Promise<SessionResult>;
  authedPost(path: string, body?: unknown): Promise<SessionResult>;
  signOut(): Promise<ApiResult>;
};

export type SessionClientOptions = {
  api: ApiClient;
  locks: LockLike;
};

export function createSessionClient({ api, locks }: SessionClientOptions): SessionClient {
  // A request that answers 401 is repeated once under the refresh lock, then once more after a
  // refresh. Repeating a POST is safe: a 401 always comes before the route writes anything, so a
  // request that answered 401 changed nothing. On the second-factor reset route the 401 can come
  // after the passkey check, which consumed the challenge; a repeated assertion is then refused
  // (403, the passkey message) because the challenge is single use. That is harmless: the screen
  // repeats only on 401, never on a 204, so it cannot reset the same person twice.
  async function authed(call: () => Promise<ApiResult>): Promise<SessionResult> {
    const initial = await call();
    if (initial.kind !== "response" || initial.status !== 401) {
      return initial;
    }

    return await locks.request("ops-session-refresh", async () => {
      // 1. Repeat the call. If it is not a 401, return it.
      const repeated = await call();
      if (repeated.kind !== "response" || repeated.status !== 401) {
        return repeated;
      }

      // 2. Otherwise post("/v1/ops/session/refresh", {}, { keepalive: true }).
      const refreshRes = await api.post("/v1/ops/session/refresh", {}, { keepalive: true });

      // 3. On 200, repeat the call once more and return it (or ended if 401).
      if (refreshRes.kind === "response" && refreshRes.status === 200) {
        const finalCall = await call();
        if (finalCall.kind === "response" && finalCall.status === 401) {
          return { kind: "ended" };
        }
        return finalCall;
      }

      // 4. On 401, return { kind: "ended" }.
      if (refreshRes.kind === "response" && refreshRes.status === 401) {
        return { kind: "ended" };
      }

      // 5. Any other refresh outcome is returned as is.
      return refreshRes;
    });
  }

  return {
    authedGet(path: string): Promise<SessionResult> {
      return authed(() => api.get(path));
    },

    authedPost(path: string, body?: unknown): Promise<SessionResult> {
      return authed(() => api.post(path, body));
    },

    async signOut(): Promise<ApiResult> {
      return await locks.request("ops-session-refresh", async () => {
        return await api.post("/v1/ops/session/end");
      });
    },
  };
}
