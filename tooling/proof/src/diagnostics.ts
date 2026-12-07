import { refusedKinds } from "./filter.js";

// What the kept report says about a problem, so a failed run can be diagnosed without the page.
// An axe finding is a rule id, its impact and a count. A request is a method, a path with its id
// segments replaced, and a status. A console problem is a level and a short category. Nothing
// here ever holds a hostname, a query string, a body, a selector, node HTML or a value, and every
// piece passes the output filter before it is stored.

export interface AxeFinding {
  rule: string;
  impact: string;
  count: number;
}

export interface RequestFinding {
  method: string;
  path: string;
  /** The response status, or 0 when the request failed before any response. */
  status: number;
  count: number;
}

export interface ConsoleFinding {
  level: string;
  category: string;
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

/**
 * The first characters of a console message, with web addresses, host names, query strings and long
 * digit runs removed. If what is left would still be refused by the output filter (a zone, an
 * account id, a slug, an address, a code), only the kinds that matched are kept.
 */
export function safeCategory(text: string): string {
  const cleaned = text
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
  addAxe(rule: string, impact: string | null | undefined, count: number): void;
  addRequest(method: string, url: string, status: number): void;
  addConsole(level: string, text: string): void;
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

export function createCollector(): DiagnosticsCollector {
  const axe: AxeFinding[] = [];
  const requests: RequestFinding[] = [];
  const consoleFindings: ConsoleFinding[] = [];
  return {
    addAxe(rule, impact, count) {
      const id = safeRuleId(rule);
      const level = safeImpact(impact);
      bump(
        axe,
        (e) => e.rule === id && e.impact === level,
        () => ({ rule: id, impact: level, count }),
        count,
      );
    },
    addRequest(method, url, status) {
      const m = safeMethod(method);
      const path = safePath(url);
      bump(
        requests,
        (e) => e.method === m && e.path === path && e.status === status,
        () => ({ method: m, path, status, count: 1 }),
        1,
      );
    },
    addConsole(level, text) {
      const l = safeLevel(level);
      const category = safeCategory(text);
      bump(
        consoleFindings,
        (e) => e.level === l && e.category === category,
        () => ({ level: l, category, count: 1 }),
        1,
      );
    },
    snapshot: () => ({
      axe: axe.map((e) => ({ ...e })),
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
        (x) => x.rule === e.rule && x.impact === e.impact,
        () => ({ ...e }),
        e.count,
      );
    }
    for (const e of part.requests) {
      bump(
        out.requests,
        (x) => x.method === e.method && x.path === e.path && x.status === e.status,
        () => ({ ...e }),
        e.count,
      );
    }
    for (const e of part.consoleErrors) {
      bump(
        out.consoleErrors,
        (x) => x.level === e.level && x.category === e.category,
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
    parts.push(`axe: ${d.axe.map((e) => `${e.rule} ${e.impact} x${String(e.count)}`).join(", ")}`);
  }
  if (d.requests.length > 0) {
    parts.push(
      `requests: ${d.requests
        .map(
          (e) =>
            `${e.method} ${e.path} ${e.status === 0 ? "failed" : String(e.status)} x${String(e.count)}`,
        )
        .join(", ")}`,
    );
  }
  if (d.consoleErrors.length > 0) {
    parts.push(
      `console: ${d.consoleErrors.map((e) => `${e.level} "${e.category}" x${String(e.count)}`).join(", ")}`,
    );
  }
  return parts.join("; ");
}
