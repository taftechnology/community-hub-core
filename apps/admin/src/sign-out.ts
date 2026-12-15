import {
  clearAccessToken,
  clearSignOutHandle,
  directoryOrigins,
  readAccessToken,
  readSignOutHandle,
} from "./directory";
import { clearReturnPath } from "./return-path";

export type SignOutDeps = {
  fetch: typeof globalThis.fetch;
  origins: ReturnType<typeof directoryOrigins>;
  readHandle: () => string | null;
  clear: () => void;
  navigate: (url: string) => void;
};

export type SignOutEverywhereDeps = {
  fetch: typeof globalThis.fetch;
  origins: ReturnType<typeof directoryOrigins>;
  readToken: () => string | null;
  clear: () => void;
  navigate: (url: string) => void;
};

// `expired`: the access token was missing or refused (401), so nothing was ended on the other
// devices. The tokens are cleared and the person lands on the sign-in notice that says so.
export type SignOutEverywhereResult = { ok: true } | { ok: false; reason?: "expired" };

export function defaultClear(): void {
  try {
    clearAccessToken();
  } catch {
    // ignore
  }
  try {
    clearSignOutHandle();
  } catch {
    // ignore
  }
  try {
    sessionStorage.removeItem("community-hub.community");
  } catch {
    // ignore
  }
}

export const defaultDeps: SignOutDeps = {
  fetch: (...args) => Reflect.apply(globalThis.fetch, globalThis, args),
  get origins() {
    return directoryOrigins();
  },
  readHandle: readSignOutHandle,
  clear: defaultClear,
  navigate: (url) => window.location.assign(url),
};

export async function signOut(deps: Partial<SignOutDeps> = defaultDeps): Promise<void> {
  const resolved = { ...defaultDeps, ...deps };
  const handle = resolved.readHandle();
  let confirmed = false;

  if (handle === null) {
    confirmed = true;
  } else if (resolved.origins === undefined) {
    confirmed = false;
  } else {
    try {
      const performFetch = resolved.fetch;
      const response = await performFetch(`${resolved.origins.auth}/v1/auth/session/end`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${handle}`,
        },
        body: "{}",
        cache: "no-store",
      });
      confirmed = response.status === 204 || response.status === 401;
    } catch {
      confirmed = false;
    }
  }

  try {
    resolved.clear();
  } catch {
    // ignore
  }
  // The next person to sign in on this tab lands on the default page, not on this one's last page.
  clearReturnPath();

  resolved.navigate(confirmed ? "/sign-in" : "/sign-in?signout=unconfirmed");
}

export const defaultEverywhereDeps: SignOutEverywhereDeps = {
  fetch: (...args) => Reflect.apply(globalThis.fetch, globalThis, args),
  get origins() {
    return directoryOrigins();
  },
  readToken: readAccessToken,
  clear: defaultClear,
  navigate: (url) => window.location.assign(url),
};

export async function signOutEverywhere(
  deps: Partial<SignOutEverywhereDeps> = defaultEverywhereDeps,
): Promise<SignOutEverywhereResult> {
  const resolved = { ...defaultEverywhereDeps, ...deps };
  const token = resolved.readToken();
  let outcome: "done" | "expired" | "failed" = "failed";

  if (resolved.origins === undefined) {
    outcome = "failed";
  } else if (token === null) {
    outcome = "expired";
  } else {
    try {
      const performFetch = resolved.fetch;
      const response = await performFetch(`${resolved.origins.api}/v1/account/sessions/end-all`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: "{}",
        cache: "no-store",
      });
      // An expired access token also answers 401 before anything is ended, so a 401 is never
      // proof that the other devices were signed out.
      outcome = response.status === 204 ? "done" : response.status === 401 ? "expired" : "failed";
    } catch {
      outcome = "failed";
    }
  }

  if (outcome === "failed") {
    return { ok: false };
  }

  try {
    resolved.clear();
  } catch {
    // ignore
  }
  clearReturnPath();

  if (outcome === "expired") {
    resolved.navigate("/sign-in?signout=expired");
    return { ok: false, reason: "expired" };
  }

  resolved.navigate("/sign-in?signout=everywhere");
  return { ok: true };
}
