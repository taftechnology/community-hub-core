import { refusedKinds } from "./filter.js";

// What the kept report says about a problem, so a failed run can be diagnosed without the page.
// An axe finding is a rule id, its impact and a count. A request is a method, a path with its id
// segments replaced, and a status. A console problem is a level and a short category. Nothing
// here ever holds a hostname, a query string, a body, node HTML, text content or a value, and every
// piece passes the output filter before it is stored. Each entry also names the screen it came
// from: the page path, with id segments as `:id`, never a host, query or fragment. An axe entry
// may name up to three element selectors, cleaned by `safeTarget`: ids masked, anything with an
// address, a host or one of the run's own values dropped, and only selector characters kept.

export interface AxeFinding {
  rule: string;
  impact: string;
  count: number;
  /** The page path where it was found, ids as `:id`. */
  screen: string;
  /** Up to three cleaned element selectors. Never node HTML or text. */
  targets: string[];
}

export interface RequestFinding {
  method: string;
  path: string;
  /** The response status, or 0 when the request failed before any response. */
  status: number;
  /** The page path the request was made from, ids as `:id`. */
  screen: string;
  count: number;
}

export interface ConsoleFinding {
  level: string;
  category: string;
  /** The page path the message came from, ids as `:id`. */
  screen: string;
  count: number;
}

export interface Diagnostics {
  axe: AxeFinding[];
  requests: RequestFinding[];
  consoleErrors: ConsoleFinding[];
}

export const EMPTY_DIAGNOSTICS: Readonly<Diagnostics> = {
  axe: [],
  requests: [],
  consoleErrors: [],
};

const MAX_ENTRIES = 30;
const MAX_SEGMENTS = 8;
const CATEGORY_CHARS = 80;
const WITHHELD = "(withheld)";
const MAX_TARGETS = 3;
const TARGET_CHARS = 120;

function isIdSegment(segment: string): boolean {
  if (/^v\d+$/.test(segment)) {
    return false;
  }
  return (
    /\d/.test(segment) ||
    /^[0-9a-f-]{16,}$/i.test(segment) ||
    segment.length > 32 ||
    !/^[A-Za-z0-9._~-]+$/.test(segment)
  );
}

/** The path only: no host, no query, no fragment, and every id-like segment as `:id`. */
export function safePath(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return WITHHELD;
  }
  const segments = pathname
    .split("/")
    .filter((segment) => segment !== "")
    .slice(0, MAX_SEGMENTS)
    .map((segment) => (isIdSegment(segment) ? ":id" : segment));
  const path = `/${segments.join("/")}`;
  return refusedKinds(path).length === 0 ? path : WITHHELD;
}

/** A level word such as `error`, or `other`. */
export function safeLevel(level: string): string {
  return /^[a-z]{1,12}$/.test(level) ? level : "other";
}

export function safeMethod(method: string): string {
  return /^[A-Z]{3,7}$/.test(method) ? method : "OTHER";
}

/** Cuts text at its first quote character (straight, back-tick or curly), dropping the rest. */
export function cutAtQuote(text: string): string {
  return text.replace(/["'`\u2018-\u201f].*$/s, "");
}

/** Cuts a line at the first quote character or Playwright locator call, whichever comes first. */
export function cutAtName(text: string): string {
  return cutAtQuote(text.replace(/(?:getBy[A-Z]|locator\().*$/s, "")).trimEnd();
}

/**
 * The first characters of a console message, cut at its first quote character, with web addresses, host names, query strings and long
 * digit runs removed. If what is left would still be refused by the output filter (a zone, an
 * account id, a slug, an address, a code), only the kinds that matched are kept.
 */
export function safeCategory(text: string): string {
  // Anything after the first quote character is cut: it is where a contact's name would be.
  const cleaned = cutAtQuote(text)
    .replace(/\bhttps?:\/\/\S+/gi, "(url)")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "(id)")
    .replace(/\S*[?#]\S*/g, "(query)")
    .replace(/\b[\w-]+(?:\.[\w-]+)+\b/g, "(host)")
    .replace(/\d{5,}/g, "(number)")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, CATEGORY_CHARS);
  const kinds = refusedKinds(cleaned);
  return kinds.length === 0 ? cleaned : `(withheld: ${kinds.join("+")})`;
}

const RUN_VALUES = ["zone", "account-id", "community-slug"];
const HOST_LIKE =
  /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|net|org|io|au|test|invalid|example|local|internal|localhost)\b/i;

/**
 * An element selector made safe to keep, or undefined when it cannot be. Ids and long digit or hex
 * runs become `:id`. A selector that holds an address, a host, a web address or one of the run's own
 * values (zone, account, slug) is dropped whole. Every attribute value is replaced by an ellipsis.
 * Only selector characters stay, at most 120.
 */
export function safeTarget(raw: string): string | undefined {
  // The run's own values are looked for before ids are masked, or a masked slug would slip by.
  if (raw.includes("@") || refusedKinds(raw).some((kind) => RUN_VALUES.includes(kind))) {
    return undefined;
  }
  const masked = raw
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id")
    .replace(/(?=[0-9a-f]*\d)[0-9a-f]{8,}/gi, ":id")
    .replace(/\d{5,}/g, ":id");
  if (masked.includes("@") || HOST_LIKE.test(masked) || refusedKinds(masked).length > 0) {
    return undefined;
  }
  // Every attribute value (quoted or bare) becomes an ellipsis: it can name a contact.
  const valueless = masked.replace(
    /\[\s*([\w-]+)\s*([~|^$*]?=)\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\]\s]*)(?:\s+[iIsS])?\s*\]/g,
    '[$1$2"…"]',
  );
  // Fail closed: a quote left outside an ellipsis could carry a name, so the target is dropped.
  if (/["']/.test(valueless.replace(/"…"/g, ""))) {
    return undefined;
  }
  const kept = valueless
    .replace(/[^A-Za-z0-9_#.:>()[\]="\-, *+~…]/g, "")
    .trim()
    .slice(0, TARGET_CHARS);
  return kept === "" || refusedKinds(kept).length > 0 ? undefined : kept;
}

/** Cleans a list of selectors, drops the ones that cannot be kept, and keeps the first three. */
export function safeTargets(raw: readonly string[]): string[] {
  const out: string[] = [];
  for (const item of raw) {
    const clean = safeTarget(item);
    if (clean !== undefined && !out.includes(clean)) {
      out.push(clean);
    }
    if (out.length === MAX_TARGETS) {
      break;
    }
  }
  return out;
}

export function safeRuleId(id: string): string {
  return /^[a-z0-9-]{1,60}$/.test(id) ? id : "other";
}

export function safeImpact(impact: string | null | undefined): string {
  return impact === "minor" ||
    impact === "moderate" ||
    impact === "serious" ||
    impact === "critical"
    ? impact
    : "unknown";
}

export interface DiagnosticsCollector {
  /** `screenUrl` is the page's address at the time. Only its path is kept. */
  addAxe(
    rule: string,
    impact: string | null | undefined,
    count: number,
    screenUrl: string,
    targets?: readonly string[],
  ): void;
  addRequest(method: string, url: string, status: number, screenUrl: string): void;
  addConsole(level: string, text: string, screenUrl: string): void;
  snapshot(): Diagnostics;
}

function bump<T extends { count: number }>(
  list: T[],
  same: (entry: T) => boolean,
  make: () => T,
  by: number,
): void {
  const found = list.find(same);
  if (found !== undefined) {
    found.count += by;
  } else if (list.length < MAX_ENTRIES) {
    list.push(make());
  }
}

function mergeTargets(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])].slice(0, MAX_TARGETS);
}

export function createCollector(): DiagnosticsCollector {
  const axe: AxeFinding[] = [];
  const requests: RequestFinding[] = [];
  const consoleFindings: ConsoleFinding[] = [];
  return {
    addAxe(rule, impact, count, screenUrl, targets = []) {
      const id = safeRuleId(rule);
      const level = safeImpact(impact);
      const screen = safePath(screenUrl);
      const clean = safeTargets(targets);
      bump(
        axe,
        (e) => e.rule === id && e.impact === level && e.screen === screen,
        () => ({ rule: id, impact: level, count, screen, targets: clean }),
        count,
      );
      const found = axe.find((e) => e.rule === id && e.impact === level && e.screen === screen);
      if (found !== undefined) {
        found.targets = mergeTargets(found.targets, clean);
      }
    },
    addRequest(method, url, status, screenUrl) {
      const m = safeMethod(method);
      const path = safePath(url);
      const screen = safePath(screenUrl);
      bump(
        requests,
        (e) => e.method === m && e.path === path && e.status === status && e.screen === screen,
        () => ({ method: m, path, status, screen, count: 1 }),
        1,
      );
    },
    addConsole(level, text, screenUrl) {
      const l = safeLevel(level);
      const category = safeCategory(text);
      const screen = safePath(screenUrl);
      bump(
        consoleFindings,
        (e) => e.level === l && e.category === category && e.screen === screen,
        () => ({ level: l, category, screen, count: 1 }),
        1,
      );
    },
    snapshot: () => ({
      axe: axe.map((e) => ({ ...e, targets: [...e.targets] })),
      requests: requests.map((e) => ({ ...e })),
      consoleErrors: consoleFindings.map((e) => ({ ...e })),
    }),
  };
}

export function mergeDiagnostics(...parts: readonly Diagnostics[]): Diagnostics {
  const out: Diagnostics = { axe: [], requests: [], consoleErrors: [] };
  for (const part of parts) {
    for (const e of part.axe) {
      bump(
        out.axe,
        (x) => x.rule === e.rule && x.impact === e.impact && x.screen === e.screen,
        () => ({ ...e, targets: [...e.targets] }),
        e.count,
      );
      const found = out.axe.find(
        (x) => x.rule === e.rule && x.impact === e.impact && x.screen === e.screen,
      );
      if (found !== undefined) {
        found.targets = mergeTargets(found.targets, e.targets);
      }
    }
    for (const e of part.requests) {
      bump(
        out.requests,
        (x) =>
          x.method === e.method &&
          x.path === e.path &&
          x.status === e.status &&
          x.screen === e.screen,
        () => ({ ...e }),
        e.count,
      );
    }
    for (const e of part.consoleErrors) {
      bump(
        out.consoleErrors,
        (x) => x.level === e.level && x.category === e.category && x.screen === e.screen,
        () => ({ ...e }),
        e.count,
      );
    }
  }
  return out;
}

export function hasDiagnostics(d: Diagnostics): boolean {
  return d.axe.length + d.requests.length + d.consoleErrors.length > 0;
}

/** One line for the note and the console: the kinds of problem and what each one was. */
export function describeDiagnostics(d: Diagnostics): string {
  const parts: string[] = [];
  if (d.axe.length > 0) {
    parts.push(
      `axe: ${d.axe
        .map((e) => {
          const at = e.targets[0] === undefined ? "" : ` at ${e.targets[0]}`;
          return `${e.rule} ${e.impact} x${String(e.count)} on ${e.screen}${at}`;
        })
        .join(", ")}`,
    );
  }
  if (d.requests.length > 0) {
    parts.push(
      `requests: ${d.requests
        .map(
          (e) =>
            `${e.method} ${e.path} ${e.status === 0 ? "failed" : String(e.status)} x${String(e.count)} on ${e.screen}`,
        )
        .join(", ")}`,
    );
  }
  if (d.consoleErrors.length > 0) {
    parts.push(
      `console: ${d.consoleErrors.map((e) => `${e.level} "${e.category}" x${String(e.count)} on ${e.screen}`).join(", ")}`,
    );
  }
  return parts.join("; ");
}
