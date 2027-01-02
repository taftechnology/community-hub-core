// @vitest-environment jsdom
import axe from "axe-core";
import type { Browser, Page } from "@playwright/test";
import { afterEach, describe, expect, it } from "vitest";

import {
  AXE_TAGS,
  axeRunOptions,
  contextOptions,
  createWatch,
  failureScreenshot,
  goToScreen,
  allowed,
  hasNoSidewaysScroll,
  maskSelectors,
  statusInMessage,
  newScreenContext,
  openAdmin,
  summariseAxe,
  textMaskPatterns,
} from "./screens.js";
import { clearKnownValues, registerSecretValue } from "./filter.js";
import { readMessage } from "./inbox.js";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("axe wrapper", () => {
  it("runs the WCAG 2.2 AA tag set with colour contrast switched on", () => {
    expect(AXE_TAGS).toEqual(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]);
    const options = axeRunOptions({ contrast: true });
    expect(options.runOnly).toEqual({ type: "tag", values: [...AXE_TAGS] });
    expect(options.rules?.["color-contrast"]).toEqual({ enabled: true });
    expect(axeRunOptions({ contrast: false }).rules?.["color-contrast"]).toEqual({
      enabled: false,
    });
  });

  it("finds a missing form label and reports rule ids only", async () => {
    document.body.innerHTML = `<main><h1>Page</h1><input type="text" /></main>`;
    const results = await axe.run(document.body, axeRunOptions({ contrast: false }));
    const summary = summariseAxe(results, []);
    expect(summary.ruleIds).toContain("label");
    expect(summary.count).toBeGreaterThan(0);
    expect(summary.findings.find((finding) => finding.rule === "label")?.impact).toBe("critical");
    expect(JSON.stringify(summary)).not.toContain("<input");
  });

  it("names the element by a sanitised selector, never its HTML", async () => {
    document.body.innerHTML = `<main><h1>Page</h1><input id="who" type="text" /></main>`;
    const results = await axe.run(document.body, axeRunOptions({ contrast: false }));
    const label = summariseAxe(results, []).findings.find((finding) => finding.rule === "label");
    expect(label?.targets).toEqual(["#who"]);
    const none = summariseAxe(
      {
        violations: [
          {
            id: "label",
            impact: "critical",
            nodes: [{ target: ["#a@b.test"] }, { target: [["iframe", "#in"]] }],
          },
        ],
      } as never,
      [],
    );
    expect(none.findings[0]?.targets).toEqual(["iframe #in"]);
  });

  it("passes a clean page", async () => {
    document.body.innerHTML = `<main><h1>Page</h1><label>Name <input type="text" /></label></main>`;
    const results = await axe.run(document.body, axeRunOptions({ contrast: false }));
    expect(summariseAxe(results, [])).toEqual({ ruleIds: [], count: 0, findings: [] });
  });

  it("drops a rule on the allow-list and keeps the rest", async () => {
    document.body.innerHTML = `<main><h1>Page</h1><input type="text" /></main>`;
    const results = await axe.run(document.body, axeRunOptions({ contrast: false }));
    expect(summariseAxe(results, ["label"]).ruleIds).not.toContain("label");
  });
});

describe("sideways scroll", () => {
  it("accepts equal widths and refuses an overflow", () => {
    expect(hasNoSidewaysScroll({ scrollWidth: 375, clientWidth: 375 })).toBe(true);
    expect(hasNoSidewaysScroll({ scrollWidth: 376, clientWidth: 375 })).toBe(false);
  });
});

describe("console and request watch", () => {
  function pageWithHandlers() {
    const handlers = new Map<string, (arg: unknown) => void>();
    const page = {
      on: (event: string, handler: (arg: unknown) => void) => {
        handlers.set(event, handler);
      },
    } as unknown as Page;
    return { page, fire: (event: string, arg: unknown) => handlers.get(event)?.(arg) };
  }
  const HOST = "https://host.example.invalid";
  const consoleError = (path: string, text = "message text that must not be kept") => ({
    type: () => "error",
    text: () => text,
    location: () => ({ url: `${HOST}${path}` }),
  });
  const failedRequest = (path: string, method = "GET", resourceType = "fetch") => ({
    url: () => `${HOST}${path}`,
    method: () => method,
    resourceType: () => resourceType,
    failure: () => ({ errorText: "net::ERR_X" }),
  });
  const response = (path: string, status: number, method = "GET", resourceType = "fetch") => ({
    status: () => status,
    url: () => `${HOST}${path}`,
    request: () => ({ method: () => method, resourceType: () => resourceType }),
  });

  it("counts console errors and failed requests outside the allow-list", () => {
    const { page, fire } = pageWithHandlers();
    const watch = createWatch({ console: ["/known"], requests: ["/v1/auth/*"] });
    watch.attach(page);
    fire("console", consoleError("/known"));
    fire("console", consoleError("/other"));
    fire("console", {
      type: () => "log",
      text: () => "x",
      location: () => ({ url: "" }),
    });
    fire("requestfailed", failedRequest("/v1/auth/session"));
    fire("requestfailed", failedRequest("/v1/people"));
    fire("response", response("/v1/people", 500));
    fire("response", response("/v1/people", 200));
    expect(watch.counts()).toEqual({ console: 1, requests: 2 });
  });

  // The admin does not read the body of every 2xx answer. When the page then loads afresh, as on
  // signing out, the browser drops the unread body and reports the answered request as aborted.
  it("does not count a request that was answered and then only had its body dropped", () => {
    const run = (status: number, errorText: string) => {
      const { page, fire } = pageWithHandlers();
      const watch = createWatch({ console: [], requests: [] });
      watch.attach(page);
      const request = {
        ...failedRequest("/v1/account/email/start", "POST"),
        failure: () => ({ errorText }),
      };
      fire("response", {
        status: () => status,
        url: () => request.url(),
        request: () => request,
      });
      fire("requestfailed", request);
      return watch.counts().requests;
    };
    expect(run(202, "net::ERR_ABORTED")).toBe(0);
    // Any other way of failing still counts, and a refusal is counted by its status as before.
    expect(run(202, "net::ERR_CONNECTION_RESET")).toBe(1);
    expect(run(403, "net::ERR_ABORTED")).toBe(2);
  });

  it("records the page path at the moment of each problem", () => {
    let current = "/people";
    const handlers = new Map<string, (arg: unknown) => void>();
    const page = {
      url: () => `${HOST}${current}?x=1`,
      on: (event: string, handler: (arg: unknown) => void) => {
        handlers.set(event, handler);
      },
    } as unknown as Page;
    const watch = createWatch({ console: [], requests: [] });
    watch.attach(page);
    handlers.get("console")?.(consoleError("/x", "Applying inline style violates CSP"));
    current = "/people/12345/edit";
    handlers.get("console")?.(consoleError("/x", "Applying inline style violates CSP"));
    handlers.get("response")?.(response("/v1/people", 500));
    const details = watch.details();
    expect(details.consoleErrors.map((e) => e.screen)).toEqual(["/people", "/people/:id/edit"]);
    expect(details.requests.map((e) => e.screen)).toEqual(["/people/:id/edit"]);
  });

  it("allows a failed request only on the screen, method, path and status an entry names", () => {
    const logo = { path: "/logo.png", status: 0, method: "GET", screen: "/g/pay/:id" };
    function run(screenUrl: string, fireIt: (fire: (e: string, a: unknown) => void) => void) {
      const handlers = new Map<string, (arg: unknown) => void>();
      const page = {
        url: () => screenUrl,
        on: (event: string, handler: (arg: unknown) => void) => {
          handlers.set(event, handler);
        },
      } as unknown as Page;
      const watch = createWatch({ console: [], requests: [logo] });
      watch.attach(page);
      fireIt((event, arg) => handlers.get(event)?.(arg));
      return watch.counts().requests;
    }
    const STRIPE = "https://checkout.stripe.com/g/pay/cs_test_a1B2c3D4";
    const ADMIN = `${HOST}/people`;
    expect(run(STRIPE, (f) => f("requestfailed", failedRequest("/logo.png")))).toBe(0);
    expect(run(STRIPE, (f) => f("response", response("/logo.png", 404)))).toBe(1);
    expect(run(STRIPE, (f) => f("requestfailed", failedRequest("/other.png")))).toBe(1);
    expect(run(ADMIN, (f) => f("requestfailed", failedRequest("/logo.png")))).toBe(1);
    expect(run(STRIPE, (f) => f("requestfailed", failedRequest("/logo.png", "POST")))).toBe(1);
  });

  it("allows only the status, method and resource type an entry names", () => {
    const { page, fire } = pageWithHandlers();
    const watch = createWatch({
      console: [{ path: "/sign-in", status: 403 }],
      requests: [{ path: "/sign-in", status: 403, method: "GET", resourceType: "document" }],
    });
    watch.attach(page);
    // Exactly the sign-out document's 403 and its console error: allowed.
    fire("response", response("/sign-in", 403, "GET", "document"));
    fire(
      "console",
      consoleError(
        "/sign-in",
        "Failed to load resource: the server responded with a status of 403 ()",
      ),
    );
    expect(watch.counts()).toEqual({ console: 0, requests: 0 });
    // Anything broader still counts: another status, another method, another resource type, another
    // path, a failure with no response, and a console error that names another status.
    fire("response", response("/sign-in", 500, "GET", "document"));
    fire("response", response("/sign-in", 403, "POST", "document"));
    fire("response", response("/sign-in", 403, "GET", "fetch"));
    fire("response", response("/sign-in/other", 403, "GET", "document"));
    fire("requestfailed", failedRequest("/sign-in", "GET", "document"));
    fire(
      "console",
      consoleError(
        "/sign-in",
        "Failed to load resource: the server responded with a status of 500 ()",
      ),
    );
    fire("console", consoleError("/sign-in", "an error with no status"));
    expect(watch.counts()).toEqual({ console: 2, requests: 5 });
  });

  it("matches statuses in console messages and prefix entries", () => {
    expect(
      statusInMessage("Failed to load resource: the server responded with a status of 403 ()"),
    ).toBe(403);
    expect(statusInMessage("no status here")).toBeUndefined();
    expect(allowed({ path: "/v1/auth/x" }, ["/v1/auth/*"])).toBe(true);
    expect(allowed({ path: "/v1/other" }, ["/v1/auth/*"])).toBe(false);
    expect(allowed({ path: "/a", status: 403 }, [{ path: "/a" }])).toBe(true);
    expect(allowed({ path: "/a" }, [{ path: "/a", status: 403 }])).toBe(false);
  });

  it("keeps only methods, id-free paths, statuses and short categories: no host, query or id", () => {
    const { page, fire } = pageWithHandlers();
    const watch = createWatch({ console: [], requests: [] });
    watch.attach(page);
    fire(
      "response",
      response("/v1/people/0a1b2c3d-1111-2222-3333-444455556666/view?x=secret", 500, "POST"),
    );
    fire(
      "console",
      consoleError("/x", "Failed to load resource: the server responded with a status of 500 ()"),
    );
    const kept = JSON.stringify(watch.details());
    expect(kept).toContain("/v1/people/:id/view");
    expect(kept).toContain("status of 500");
    for (const never of ["example", "host", "secret", "0a1b2c3d", "?", "https"]) {
      expect(kept).not.toContain(never);
    }
    expect(JSON.stringify(watch)).not.toContain("status of");
    expect(JSON.stringify(watch.counts())).not.toContain("example");
  });

  it.each(["https://host.example.invalid/x", "host.example.invalid", "x"])(
    "refuses an allow-list entry that is not a fixed path: %s",
    (entry) => {
      expect(() => createWatch({ console: [entry], requests: [] })).toThrow();
      expect(() => createWatch({ console: [], requests: [{ path: entry }] })).toThrow();
    },
  );
});

describe("navigation", () => {
  function fakeNavPage() {
    const log: string[] = [];
    const page = {
      goto: (url: string) => {
        log.push(`goto ${url}`);
        return Promise.resolve(null);
      },
      reload: () => {
        log.push("reload");
        return Promise.resolve(null);
      },
      locator: (selector: string) => ({
        getByText: (text: string, options: unknown) => ({
          click: () => {
            log.push(`click ${selector} ${text} ${JSON.stringify(options)}`);
            return Promise.resolve();
          },
        }),
      }),
    } as unknown as Page;
    return { page, log };
  }

  it("moves through the nav by label", async () => {
    const { page, log } = fakeNavPage();
    await goToScreen(page, "All Contacts");
    expect(log).toEqual(['click nav All Contacts {"exact":true}']);
  });

  it.each(["/people", "https://x.example.invalid/a", "people/all", "../x"])(
    "refuses a path as the screen: %s",
    async (value) => {
      const { page, log } = fakeNavPage();
      await expect(goToScreen(page, value)).rejects.toThrow();
      expect(log).toEqual([]);
    },
  );

  it("opens the admin at its root by default", async () => {
    const { page, log } = fakeNavPage();
    await openAdmin(page, "https://admin.example.invalid");
    await openAdmin(page, "https://admin.example.invalid/");
    expect(log).toEqual([
      "goto https://admin.example.invalid/",
      "goto https://admin.example.invalid/",
    ]);
  });

  it.each(["/contacts", "/contacts/", "/settings/users", "/groups/abc", "/sign-in"])(
    "opens the page path %s on the admin's own origin",
    async (path) => {
      const { page, log } = fakeNavPage();
      await openAdmin(page, "https://admin.example.invalid/", path);
      expect(log).toEqual([`goto https://admin.example.invalid${path}`]);
    },
  );

  it("opens a page path together with a fragment", async () => {
    const { page, log } = fakeNavPage();
    await openAdmin(page, "https://admin.example.invalid/", "/contacts", "#a");
    expect(log).toEqual(["goto https://admin.example.invalid/contacts#a"]);
  });

  it.each([
    "contacts",
    "",
    "//other.example.invalid/x",
    "https://other.example.invalid/x",
    "/../x",
    "/a/../b",
    "/..",
    "/a?b=1",
    "/a#b",
    "/a\\b",
  ])("refuses the path %j", async (path) => {
    const { page, log } = fakeNavPage();
    await expect(openAdmin(page, "https://admin.example.invalid/", path)).rejects.toThrow("path");
    expect(log).toEqual([]);
  });

  it.each(["x", "/settings", "invite=x", "?a=1"])(
    "refuses a fragment that does not start with #: %s",
    async (fragment) => {
      const { page, log } = fakeNavPage();
      await expect(
        openAdmin(page, "https://admin.example.invalid/", "/", fragment),
      ).rejects.toThrow("fragment");
      expect(log).toEqual([]);
    },
  );

  it("opens the root with a fragment that starts with #", async () => {
    const { page, log } = fakeNavPage();
    await openAdmin(page, "https://admin.example.invalid/", "/", "#a");
    expect(log).toEqual(["goto https://admin.example.invalid/#a"]);
  });

  it.each([
    "https://admin.example.invalid/settings",
    "https://admin.example.invalid/#invite=x",
    "https://admin.example.invalid/?a=1",
  ])("refuses an admin address that already holds a path, query or fragment: %s", async (url) => {
    const { page, log } = fakeNavPage();
    await expect(openAdmin(page, url)).rejects.toThrow();
    expect(log).toEqual([]);
  });
});

describe("browser contexts", () => {
  it("sets the colour scheme and size before the first load", () => {
    expect(contextOptions("light")).toEqual({
      colorScheme: "light",
      viewport: { width: 1280, height: 800 },
    });
    expect(contextOptions("dark")).toEqual({
      colorScheme: "dark",
      viewport: { width: 375, height: 812 },
    });
  });

  it("creates the context with those options", async () => {
    let seen: unknown;
    const browser = {
      newContext: (options: unknown) => {
        seen = options;
        return Promise.resolve({});
      },
    } as unknown as Browser;
    await newScreenContext(browser, "dark");
    expect(seen).toEqual(contextOptions("dark"));
  });
});

describe("failure screenshots", () => {
  afterEach(() => {
    clearKnownValues();
  });

  function recordingPage() {
    let options: { mask?: { target: string }[]; path?: string } = {};
    const page = {
      locator: (selector: string) => ({ target: `css:${selector}` }),
      getByText: (pattern: RegExp) => ({ target: `text:${String(pattern)}` }),
      screenshot: (given: typeof options) => {
        options = given;
        return Promise.resolve(Buffer.alloc(0));
      },
    } as unknown as Page;
    return { page, taken: () => options };
  }

  it("masks the set-up key, the backup-code list and every input", async () => {
    const { page, taken } = recordingPage();
    await failureScreenshot(page, "/tmp/x/fail.png");
    expect(taken().path).toBe("/tmp/x/fail.png");
    const masked = (taken().mask ?? []).map((m) => m.target);
    for (const selector of maskSelectors()) {
      expect(masked).toContain(`css:${selector}`);
    }
    for (const part of [
      "input",
      "textarea",
      ".font-mono",
      "ul[role=list]",
      "[role=img]",
      "iframe",
    ]) {
      expect(masked.join(" ")).toContain(part);
    }
  });

  it("covers every iframe whole, since text inside a frame cannot be matched", () => {
    expect(maskSelectors()).toContain("iframe");
  });

  it("also masks visible text holding an address, a uuid, the zone, the slug and the account id", async () => {
    const { page, taken } = recordingPage();
    await failureScreenshot(page, "/tmp/x/fail.png", {
      zone: "staging.example.test",
      communitySlug: "proof-0a1b2c3d",
      accountId: "123456789012",
    });
    const masked = (taken().mask ?? []).map((m) => m.target).filter((t) => t.startsWith("text:"));
    expect(masked).toEqual([
      "text:/@/",
      "text:/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i",
      "text:/staging\\.example\\.test/i",
      "text:/proof-0a1b2c3d/i",
      "text:/123456789012/i",
      "text:/Proofchild/i",
    ]);
  });
});

describe("secrets and the made-up child in text masks", () => {
  afterEach(() => {
    clearKnownValues();
  });

  const covers = (text: string) => textMaskPatterns({}).some((pattern) => pattern.test(text));

  it("covers the made-up child's name before anything has registered it", () => {
    expect(covers("Proofchild Proofabc")).toBe(true);
    expect(covers("PROOFCHILD")).toBe(true);
  });

  it.each([
    ["registered with hyphens", "wxyz-2345-kmnp"],
    ["registered without them", "wxyz2345kmnp"],
  ])("covers a code %s however it is grouped", (_name, value) => {
    registerSecretValue(value);
    for (const shown of ["WXYZ-2345-KMNP", "wxyz2345kmnp", "code: WXYZ 2345 KMNP."]) {
      expect(covers(shown)).toBe(true);
    }
    expect(covers("WXYZ-2345-KMNQ")).toBe(false);
  });

  it("takes a value literally, whatever characters it holds", () => {
    registerSecretValue("a.b+c(d)[e*f\\g/h");
    expect(covers("saw a.b+c(d)[e*f\\g/h here")).toBe(true);
    expect(covers("saw aXb+c(d)[e*f\\g/h here")).toBe(false);
  });

  it("leaves a value of under six characters showing, hyphens not counted", () => {
    registerSecretValue("12345");
    registerSecretValue("1-2-3-4-5");
    expect(covers("row 12345")).toBe(false);
    registerSecretValue("654321");
    expect(covers("code 654321")).toBe(true);
  });

  it("covers an emailed code once it has been read from the inbox", async () => {
    const at = new Date();
    const inbox = {
      sink: {
        records: () => [{ kind: "otp" as const, to: "a@b.test", code: "40718265", at }],
      },
      now: () => 0,
      sleep: () => Promise.resolve(),
    };
    expect(covers("40718265")).toBe(false);
    await readMessage(inbox, { recipient: "a@b.test", kind: "sign-in" });
    expect(covers("40718265")).toBe(true);
  });
});

describe("text mask patterns", () => {
  const known = {
    zone: "staging.example.test",
    communitySlug: "proof-0a1b2c3d",
    accountId: "123456789012",
  };
  const matches = (text: string) => textMaskPatterns(known).some((pattern) => pattern.test(text));

  it.each([
    "someone@inbox.staging.example.test",
    "a@b",
    "INBOX.STAGING.EXAMPLE.TEST",
    "community proof-0a1b2c3d",
    "account 123456789012",
    "0a1b2c3d-1111-2222-3333-444455556666",
  ])("covers %s", (text) => {
    expect(matches(text)).toBe(true);
  });

  it.each(["Users & Roles", "Invitation sent", "stagingXexampleXtest", "proof-0a1b2c3e"])(
    "leaves %s showing",
    (text) => {
      expect(matches(text)).toBe(false);
    },
  );

  it("treats a dot in the zone as a dot, not any character", () => {
    expect(textMaskPatterns({ zone: "a.b" }).some((pattern) => pattern.test("axb"))).toBe(false);
  });

  it("adds only the values it is given, beside an address, a uuid and the child's name", () => {
    clearKnownValues();
    expect(textMaskPatterns({})).toHaveLength(3);
    expect(textMaskPatterns({ zone: "" })).toHaveLength(3);
  });
});
