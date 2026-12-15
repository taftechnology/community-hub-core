import { SHELL_PATHS } from "./routes";
import { isSupportTab } from "./support-session";

// The page a signed-out visitor asked for, kept for the tab so sign-in can bring them back to it.
// A pathname only: a query can carry a search term, and personal data never goes in a URL.
export const RETURN_PATH_KEY = "community-hub.return-path";

const MAX_LENGTH = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// A remembered path is used only if it is a path on this site that the admin router serves. This
// is what stops an open redirect through the stored value.
export function isSafeReturnPath(path: string, routes: readonly string[] = SHELL_PATHS): boolean {
  if (path === "" || path.length > MAX_LENGTH) {
    return false;
  }
  if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\")) {
    return false;
  }
  if (/[?#\\]/.test(path) || path.includes(":")) {
    return false;
  }
  if (path === "/sign-in") {
    return false;
  }
  const parts = path.split("/");
  return routes.some((route) => {
    const pattern = route.split("/");
    return (
      pattern.length === parts.length &&
      pattern.every((segment, index) => {
        const part = parts[index] ?? "";
        return segment.startsWith(":") ? UUID.test(part) : segment === part;
      })
    );
  });
}

export function rememberReturnPath(pathname: string): void {
  // An admin session has no staff sign-in to come back from, so it keeps no page for one.
  if (isSupportTab()) {
    return;
  }
  const end = pathname.search(/[?#]/);
  const path = end === -1 ? pathname : pathname.slice(0, end);
  try {
    sessionStorage.setItem(RETURN_PATH_KEY, path);
  } catch {
    // Storage that throws means no remembered page, not a crash.
  }
}

export function clearReturnPath(): void {
  try {
    sessionStorage.removeItem(RETURN_PATH_KEY);
  } catch {
    // ignore
  }
}

// Reads the remembered path and removes it, whether or not it is used.
export function takeReturnPath(): string | undefined {
  let stored: string | null = null;
  try {
    stored = sessionStorage.getItem(RETURN_PATH_KEY);
  } catch {
    stored = null;
  }
  clearReturnPath();
  return stored !== null && isSafeReturnPath(stored) ? stored : undefined;
}
