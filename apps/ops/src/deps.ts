export type LockLike = {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
};

// A tab opened at the moment of a click, so the browser lets it open, and pointed at its address
// once the address is known.
export type OpenedTab = {
  navigate: (url: string) => void;
  close: () => void;
};

// The admin is at admin.<zone>; the ops console is at ops.au.<zone> (infra aws-ingress).
export function adminOriginFor(hostname: string): string | undefined {
  const match = /^ops\.au\.(.+)$/.exec(hostname.toLowerCase());
  return match === null ? undefined : `https://admin.${match[1]}`;
}

export type OpsDeps = {
  fetch: typeof fetch;
  credentials: Pick<CredentialsContainer, "get" | "create"> | undefined;
  locks: LockLike | undefined;
  publicKeyCredentialSupported: boolean;
  // Where the community admin is, and how to open a tab. Absent when the console cannot tell.
  adminOrigin?: string | undefined;
  openTab?: (() => OpenedTab | null) | undefined;
};

export function browserDeps(): OpsDeps {
  const locks: LockLike | undefined =
    typeof navigator !== "undefined" && "locks" in navigator && navigator.locks
      ? {
          request: <T>(name: string, callback: () => Promise<T>): Promise<T> =>
            navigator.locks.request(name, callback) as Promise<T>,
        }
      : undefined;

  const credentials: Pick<CredentialsContainer, "get" | "create"> | undefined =
    typeof navigator !== "undefined" && "credentials" in navigator && navigator.credentials
      ? navigator.credentials
      : undefined;

  const publicKeyCredentialSupported =
    typeof window !== "undefined" && typeof window.PublicKeyCredential === "function";

  const fetchFn = typeof window !== "undefined" ? window.fetch.bind(window) : fetch;

  const adminOrigin =
    typeof window !== "undefined" ? adminOriginFor(window.location.hostname) : undefined;

  const openTab = (): OpenedTab | null => {
    const opened = window.open("about:blank", "_blank");
    if (opened === null) {
      return null;
    }
    return {
      navigate: (url) => {
        // The admin gets no handle back to the ops page.
        opened.opener = null;
        opened.location.replace(url);
      },
      close: () => opened.close(),
    };
  };

  return {
    fetch: fetchFn,
    credentials,
    locks,
    publicKeyCredentialSupported,
    adminOrigin,
    openTab: typeof window !== "undefined" ? openTab : undefined,
  };
}
