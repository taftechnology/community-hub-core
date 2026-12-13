import { vi } from "vitest";

import { installCommunitiesList, type CommunityInput } from "./communities-list";

// The shared fixtures and the fetch double for the Help & Support screens. Everything here is
// synthetic: addresses are @example.test, and the sentinel texts are split so no secret scanner
// matches them.

export const ACCESS_KEY = "community-hub.access-token";
export const HANDLE_KEY = "community-hub.signout-handle";
export const COMMUNITY_KEY = "community-hub.community";
export const TOKEN = "admin-token-" + "1";
export const HANDLE = "signout-handle-" + "1";

export const REFERENCE = "SR-7KQ4-M2XD-9H3W";
export const REQUEST_ID = "11111111-1111-4111-8111-111111111111";
export const OTHER_ID = "22222222-2222-4222-8222-222222222222";
export const MESSAGE_ID_1 = "33333333-3333-4333-8333-333333333331";
export const MESSAGE_ID_2 = "33333333-3333-4333-8333-333333333332";
export const SUBJECT_SENTINEL = "SUBJECT-" + "SENTINEL-1";
export const MESSAGE_SENTINEL = "MESSAGE-" + "SENTINEL-1";

export const CONFIRM_LABEL =
  "I have not included any child's details or other people's personal details.";
export const CONFIRM_ERROR = "Tick the box to confirm no personal details are included";
export const WARNING =
  "Don't include children's details or any other personal data. Describe the problem in general terms, for example 'the Groups list won't load'. We never need a child's name, date of birth or health details to help you.";
export const KEPT =
  "Your request is kept in Australia. Only you and Community Hub support staff can read it.";

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function empty(status: number): Response {
  return new Response(null, { status });
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export function createStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, val: string) => {
      store.set(key, String(val));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size;
    },
  };
}

export function signInTokens(): void {
  sessionStorage.setItem(ACCESS_KEY, TOKEN);
  sessionStorage.setItem(HANDLE_KEY, HANDLE);
  sessionStorage.setItem(COMMUNITY_KEY, "parish");
}

export type Call = { path: string; url: string; body: unknown; headers: Headers };
export type Handler = (body: unknown, headers: Headers) => Response | Promise<Response>;

export type SupportApiOptions = {
  // What the capabilities answer says about the switch. "absent" leaves the key out.
  supportRequests?: boolean | "absent";
  suspended?: boolean;
  billingState?: "ok" | "read_only" | "none";
  // Replaces the capabilities answer.
  capabilities?: Handler;
  handlers?: Record<string, Handler>;
  communities?: readonly CommunityInput[];
};

export function summary(overrides: Record<string, unknown> = {}) {
  return {
    id: REQUEST_ID,
    reference: REFERENCE,
    category: "problem",
    subject: SUBJECT_SENTINEL,
    status: "open",
    createdAt: "2026-01-05T09:15:00.000Z",
    updatedAt: "2026-01-06T10:30:00.000Z",
    ...overrides,
  };
}

// One message as the service sends it: written by you, with its text and no removal.
export function message(id: string, body: string | null, overrides: Record<string, unknown> = {}) {
  return {
    id,
    author: "you",
    body,
    removed: null,
    createdAt: "2026-01-05T09:15:00.000Z",
    ...overrides,
  };
}

export function thread(
  overrides: { request?: Record<string, unknown>; messages?: unknown[] } = {},
): { request: Record<string, unknown>; messages: unknown[] } {
  return {
    request: { ...summary(), closedAt: null, subjectRemoved: null, ...overrides.request },
    messages: overrides.messages ?? [message(MESSAGE_ID_1, MESSAGE_SENTINEL)],
  };
}

// Installs the fetch double and the communities list. Returns every call, in order.
export function installSupportApi(options: SupportApiOptions = {}): {
  calls: Call[];
  supportCalls: () => Call[];
} {
  const calls: Call[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const headers = new Headers(init?.headers);
    const body: unknown =
      typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ path, url, body, headers });

    if (path === "/v1/access/capabilities") {
      if (options.capabilities !== undefined) {
        return options.capabilities(body, headers);
      }
      return json(200, {
        permissions: {},
        entitlements: {},
        roles: { communityAdmin: false, orgOwner: false, orgAdmin: false },
        userId: null,
        suspended: options.suspended === true,
        ...(options.supportRequests === "absent"
          ? {}
          : { supportRequests: options.supportRequests ?? true }),
      });
    }
    if (path === "/v1/billing/status") {
      return json(200, {
        state: options.billingState ?? "ok",
        trial_end: null,
        grace_until: null,
        canView: true,
        canManage: true,
      });
    }
    if (path === "/v1/account/profile/read") {
      return json(200, { name: "Ada Person", email: "ada@example.test" });
    }
    const handler = options.handlers?.[path];
    if (handler !== undefined) {
      return handler(body, headers);
    }
    return new Response(null, { status: 404 });
  });
  installCommunitiesList(options.communities ?? ["parish"]);
  return {
    calls,
    supportCalls: () => calls.filter((call) => call.path.startsWith("/v1/support/")),
  };
}
