import AxeBuilder from "@axe-core/playwright";
import type { AxeResults, RunOptions } from "axe-core";
import type { Browser, BrowserContext, Page } from "@playwright/test";

import {
  createCollector,
  safePath,
  safeRuleId,
  safeTargets,
  type Diagnostics,
} from "./diagnostics.js";
import { escapeRegExp, MINOR_GIVEN_NAME, secretValuePatterns } from "./filter.js";

// What the harness checks on a screen. It reports counts, rule ids, the page path and a few
// cleaned element selectors: never page text, node HTML, a host, a query or a console message.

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
  /** One entry per kept rule: id, impact, node count and up to three cleaned selectors. No node HTML. */
  findings: {
    rule: string;
    impact: string | null | undefined;
    count: number;
    targets: string[];
  }[];
}

export function summariseAxe(
  results: Pick<AxeResults, "violations">,
  allow: readonly string[],
): AxeSummary {
  const kept = results.violations.filter((violation) => !allow.includes(violation.id));
  return {
    ruleIds: kept.map((violation) => violation.id),
    count: kept.reduce((total, violation) => total + violation.nodes.length, 0),
    findings: kept.map((violation) => ({
      rule: safeRuleId(violation.id),
      impact: violation.impact,
      count: violation.nodes.length,
      targets: safeTargets(
        violation.nodes.map((node) =>
          (node.target as readonly (string | readonly string[])[])
            .map((part) => (typeof part === "string" ? part : part.join(" ")))
            .join(" "),
        ),
      ),
    })),
  };
}

/** The longest the harness waits for running animations and transitions to end. */
export const SETTLE_CAP_MS = 2_000;

/**
 * Waits until the page's CSS transitions and animations have finished, so axe measures the colours
 * the page settles on and not a colour part-way through a light-to-dark transition. It uses the
 * Web Animations API only: no style or stylesheet is injected, so it works under the staging CSP.
 */
export async function settleAnimations(page: Page): Promise<void> {
  await page.evaluate(async (cap) => {
    const running = document
      .getAnimations()
      .map((animation) => animation.finished.catch(() => undefined));
    await Promise.race([Promise.all(running), new Promise((resolve) => setTimeout(resolve, cap))]);
  }, SETTLE_CAP_MS);
}

/** The longest the harness waits for a screen still loading to give its title. */
export const TITLE_CAP_MS = 5_000;

/**
 * The admin's title is empty until the screen's own code has loaded, which takes longer on staging.
 * A title that stays empty is still reported: the wait ends and axe reads the page as it is.
 */
async function settleTitle(page: Page): Promise<void> {
  await page
    .waitForFunction(
      () => [...document.querySelectorAll("h1")].every((title) => title.textContent?.trim() !== ""),
      undefined,
      { timeout: TITLE_CAP_MS },
    )
    .catch(() => undefined);
}

export async function checkAxe(page: Page, allow: readonly string[] = []): Promise<AxeSummary> {
  await settleTitle(page);
  await settleAnimations(page);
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

/** A fixed path, plus optional narrowing. A narrower entry allows only what it names. */
export interface AllowRule {
  path: string;
  /** For a console error, the status in "responded with a status of N". */
  status?: number;
  method?: string;
  resourceType?: string;
  /** The page path the problem happened on, ids as `:id`. A failed request has status 0. */
  screen?: string;
}

export type AllowEntry = string | AllowRule;

export interface Allow {
  /** Fixed path patterns: an exact path, or a prefix ending in `*`. Never a host. */
  console: readonly AllowEntry[];
  requests: readonly AllowEntry[];
}

export function allowRule(entry: AllowEntry): AllowRule {
  return typeof entry === "string" ? { path: entry } : entry;
}

function assertPaths(entries: readonly AllowEntry[]): void {
  for (const entry of entries) {
    const path = allowRule(entry).path;
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("://")) {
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

export interface Observed {
  path: string;
  status?: number | undefined;
  method?: string | undefined;
  resourceType?: string | undefined;
  screen?: string | undefined;
}

/** True when the observation matches an entry on its path and on every field the entry names. */
export function allowed(observed: Observed, entries: readonly AllowEntry[]): boolean {
  return entries.some((entry) => {
    const rule = allowRule(entry);
    const pathOk = rule.path.endsWith("*")
      ? observed.path.startsWith(rule.path.slice(0, -1))
      : observed.path === rule.path;
    return (
      pathOk &&
      (rule.status === undefined || rule.status === observed.status) &&
      (rule.method === undefined || rule.method === observed.method) &&
      (rule.resourceType === undefined || rule.resourceType === observed.resourceType) &&
      (rule.screen === undefined || rule.screen === observed.screen)
    );
  });
}

/** The status a failed-resource console message names, if it names one. */
export function statusInMessage(text: string): number | undefined {
  const match = /status of (\d{3})\b/.exec(text);
  return match?.[1] === undefined ? undefined : Number(match[1]);
}

/** The page's address now, or "" when the page cannot say. Only its path is ever kept. */
export function screenOf(page: Page): string {
  try {
    return page.url();
  } catch {
    return "";
  }
}

export interface Watch {
  attach(page: Page): void;
  counts(): { console: number; requests: number };
  /** What the problems were: methods, id-free paths, statuses and short categories only. */
  details(): Diagnostics;
}

/** Counts the problems, and keeps only what `diagnostics.ts` allows: never a host or a body. */
export function createWatch(allow: Allow): Watch {
  assertPaths(allow.console);
  assertPaths(allow.requests);
  let consoleErrors = 0;
  let failedRequests = 0;
  const found = createCollector();
  // Requests that got a success or redirect answer.
  const answered = new WeakSet<object>();
  return {
    attach(page) {
      const screen = (): string => (typeof page.url === "function" ? screenOf(page) : "");
      page.on("console", (message) => {
        if (message.type() !== "error") {
          return;
        }
        const text = message.text();
        const observed = {
          path: pathOf(message.location().url),
          status: statusInMessage(text),
        };
        if (!allowed(observed, allow.console)) {
          consoleErrors += 1;
          found.addConsole(message.type(), text, screen());
        }
      });
      page.on("requestfailed", (request) => {
        // Answered, and only the unread body dropped by a later page load: not a failed request.
        if (answered.has(request) && request.failure()?.errorText === "net::ERR_ABORTED") {
          return;
        }
        const observed = {
          path: pathOf(request.url()),
          status: 0,
          method: request.method(),
          resourceType: request.resourceType(),
          screen: safePath(screen()),
        };
        if (!allowed(observed, allow.requests)) {
          failedRequests += 1;
          found.addRequest(request.method(), request.url(), 0, screen());
        }
      });
      page.on("response", (response) => {
        if (response.status() < 400) {
          answered.add(response.request());
          return;
        }
        const request = response.request();
        const observed = {
          path: pathOf(response.url()),
          status: response.status(),
          method: request.method(),
          resourceType: request.resourceType(),
          screen: safePath(screen()),
        };
        if (!allowed(observed, allow.requests)) {
          failedRequests += 1;
          found.addRequest(request.method(), response.url(), response.status(), screen());
        }
      });
    },
    counts: () => ({ console: consoleErrors, requests: failedRequests }),
    details: () => found.snapshot(),
    toJSON: () => ({ console: consoleErrors, requests: failedRequests }),
  } as Watch;
}

// ---- navigation -------------------------------------------------------------------------------

/**
 * Opens an admin page by its path on the admin's own origin (default: the root). Any page path
 * loads the app, so a screen can be opened directly. The path must start with `/` (not `//`), and
 * must hold no `..`, backslash, query or fragment, so it can never leave the origin. The optional
 * `fragment` (such as an invitation's `#invite=...`) is added to that one navigation. It must be
 * empty or start with `#`, so it can never become a path or a query.
 */
export async function openAdmin(
  page: Page,
  adminUrl: string,
  path = "/",
  fragment = "",
): Promise<void> {
  if (
    !path.startsWith("/") ||
    path.startsWith("//") ||
    /[?#\\]/.test(path) ||
    path.split("/").includes("..")
  ) {
    throw new Error("the path must start with / and hold no .., query, fragment or backslash");
  }
  if (fragment !== "" && !fragment.startsWith("#")) {
    throw new Error("the fragment must start with #");
  }
  const url = new URL(adminUrl);
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new Error("the admin address is its origin only");
  }
  await page.goto(`${url.origin}${path}${fragment}`);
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

/**
 * The set-up key, the backup-code list, the QR picture, every code or text input, and every iframe.
 * An iframe is covered whole: its content (a payment form, say) is cross-origin, so no selector or
 * text pattern from here can reach inside it.
 */
export function maskSelectors(): readonly string[] {
  return ["input", "textarea", ".font-mono", "ul[role=list]", "[role=img]", "iframe"];
}

/** The run's own values, which a screenshot must never show as text. All optional. */
export interface KnownText {
  zone?: string | undefined;
  accountId?: string | undefined;
  communitySlug?: string | undefined;
}

const UUID_SHAPE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/**
 * Patterns for visible text that a failure screenshot covers: anything holding the run's zone, an
 * address (an `@`), the community slug, the account id, a UUID-shaped value such as a user id, the
 * made-up child's name, or a secret value the output filter has been told (a code, say).
 */
export function textMaskPatterns(known: KnownText): RegExp[] {
  const patterns: RegExp[] = [/@/, UUID_SHAPE];
  for (const value of [known.zone, known.communitySlug, known.accountId]) {
    if (value !== undefined && value !== "") {
      patterns.push(new RegExp(escapeRegExp(value), "i"));
    }
  }
  patterns.push(new RegExp(MINOR_GIVEN_NAME, "i"), ...secretValuePatterns());
  return patterns;
}

/**
 * Covers inputs, code displays and every iframe (whole) by selector, and any visible text from
 * `textMaskPatterns`. The text patterns reach the main page only, never the inside of a frame.
 */
export async function failureScreenshot(
  page: Page,
  path: string,
  known: KnownText = {},
): Promise<void> {
  await page.screenshot({
    path,
    mask: [
      ...maskSelectors().map((selector) => page.locator(selector)),
      ...textMaskPatterns(known).map((pattern) => page.getByText(pattern)),
    ],
  });
}
