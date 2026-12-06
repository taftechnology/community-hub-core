import AxeBuilder from "@axe-core/playwright";
import type { AxeResults, RunOptions } from "axe-core";
import type { Browser, BrowserContext, Page } from "@playwright/test";

// What the harness checks on a screen. It reports counts and rule ids only: never page text, a
// URL, a selector's content or a console message.

// ---- axe --------------------------------------------------------------------------------------

export const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] as const;

export function axeRunOptions(options: { contrast: boolean }): RunOptions {
  return {
    runOnly: { type: "tag", values: [...AXE_TAGS] },
    rules: { "color-contrast": { enabled: options.contrast } },
  };
}

export interface AxeSummary {
  ruleIds: string[];
  count: number;
}

export function summariseAxe(
  results: Pick<AxeResults, "violations">,
  allow: readonly string[],
): AxeSummary {
  const kept = results.violations.filter((violation) => !allow.includes(violation.id));
  return {
    ruleIds: kept.map((violation) => violation.id),
    count: kept.reduce((total, violation) => total + violation.nodes.length, 0),
  };
}

export async function checkAxe(page: Page, allow: readonly string[] = []): Promise<AxeSummary> {
  const results = await new AxeBuilder({ page })
    .withTags([...AXE_TAGS])
    .options({ rules: { "color-contrast": { enabled: true } } })
    .analyze();
  return summariseAxe(results, allow);
}

// ---- sideways scroll --------------------------------------------------------------------------

export function hasNoSidewaysScroll(metrics: {
  scrollWidth: number;
  clientWidth: number;
}): boolean {
  return metrics.scrollWidth <= metrics.clientWidth;
}

export async function checkNoSidewaysScroll(page: Page): Promise<boolean> {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  return hasNoSidewaysScroll(metrics);
}

// ---- console errors and failed requests -------------------------------------------------------

export interface Allow {
  /** Fixed path patterns: an exact path, or a prefix ending in `*`. Never a host. */
  console: readonly string[];
  requests: readonly string[];
}

function assertPaths(entries: readonly string[]): void {
  for (const entry of entries) {
    if (!entry.startsWith("/") || entry.startsWith("//") || entry.includes("://")) {
      throw new Error("allow-list entries must be fixed paths");
    }
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

function allowed(path: string, entries: readonly string[]): boolean {
  return entries.some((entry) =>
    entry.endsWith("*") ? path.startsWith(entry.slice(0, -1)) : path === entry,
  );
}

export interface Watch {
  attach(page: Page): void;
  counts(): { console: number; requests: number };
}

/** Counts only. It keeps no message text and no URL. */
export function createWatch(allow: Allow): Watch {
  assertPaths(allow.console);
  assertPaths(allow.requests);
  let consoleErrors = 0;
  let failedRequests = 0;
  return {
    attach(page) {
      page.on("console", (message) => {
        if (message.type() === "error" && !allowed(pathOf(message.location().url), allow.console)) {
          consoleErrors += 1;
        }
      });
      page.on("requestfailed", (request) => {
        if (!allowed(pathOf(request.url()), allow.requests)) {
          failedRequests += 1;
        }
      });
      page.on("response", (response) => {
        if (response.status() >= 400 && !allowed(pathOf(response.url()), allow.requests)) {
          failedRequests += 1;
        }
      });
    },
    counts: () => ({ console: consoleErrors, requests: failedRequests }),
    toJSON: () => ({ console: consoleErrors, requests: failedRequests }),
  } as Watch;
}

// ---- navigation -------------------------------------------------------------------------------

/**
 * Opens the admin at its root. A deep link answers 403 on reload, so nothing else is opened, and a
 * `#invite=` fragment is set in-page by the invitation journey, not here.
 */
export async function openAdminRoot(page: Page, adminUrl: string): Promise<void> {
  const url = new URL(adminUrl);
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new Error("the admin is opened at its root only");
  }
  await page.goto(`${url.origin}/`);
}

/** Moves to a screen through the nav, by its label. It refuses anything that looks like a path. */
export async function goToScreen(page: Page, label: string): Promise<void> {
  if (label === "" || /[/\\]|:\/\/|\.\./.test(label)) {
    throw new Error("screens are reached through the nav by label, not by path");
  }
  await page.locator("nav").getByText(label, { exact: true }).click();
}

// ---- browser contexts -------------------------------------------------------------------------

export type Scheme = "light" | "dark";

/** Set before the first load, because a stored theme overrides the scheme afterwards. */
export function contextOptions(scheme: Scheme): {
  colorScheme: Scheme;
  viewport: { width: number; height: number };
} {
  return {
    colorScheme: scheme,
    viewport: scheme === "light" ? { width: 1280, height: 800 } : { width: 375, height: 812 },
  };
}

export function newScreenContext(browser: Browser, scheme: Scheme): Promise<BrowserContext> {
  return browser.newContext(contextOptions(scheme));
}

// ---- failure screenshots ----------------------------------------------------------------------

/** The set-up key, the backup-code list, the QR picture and every code or text input. */
export function maskSelectors(): readonly string[] {
  return ["input", "textarea", ".font-mono", "ul[role=list]", "[role=img]"];
}

export async function failureScreenshot(page: Page, path: string): Promise<void> {
  await page.screenshot({
    path,
    mask: maskSelectors().map((selector) => page.locator(selector)),
  });
}
