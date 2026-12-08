import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { router } from "./shell.js";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(
  join(here, "../../../infra/modules/aws-admin-static/spa-rewrite.js"),
  "utf8",
);

interface CfRequest {
  uri: string;
  querystring: Record<string, { value: string }>;
}
type Handler = (event: { request: CfRequest }) => CfRequest;

const handler = new Function(`${source}; return handler;`)() as Handler;

function run(uri: string, querystring: CfRequest["querystring"] = {}): CfRequest {
  return handler({ request: { uri, querystring } });
}

describe("spa-rewrite.js (CloudFront viewer-request function)", () => {
  it.each([
    "/contacts",
    "/contacts/",
    "/settings/users",
    "/sign-in",
    "/groups/abc",
    "/v1.2/contacts",
    "/a.b/",
  ])("rewrites the page path %s to /index.html", (uri) => {
    expect(run(uri).uri).toBe("/index.html");
  });

  it("never changes the query string", () => {
    const querystring = { billing: { value: "success" } };
    const out = run("/contacts", querystring);
    expect(out.uri).toBe("/index.html");
    expect(out.querystring).toBe(querystring);
    expect(out.querystring).toEqual({ billing: { value: "success" } });
  });

  it.each([
    "/",
    "/index.html",
    "/favicon.svg",
    "/assets/shell-abc.js",
    "/assets/",
    "/assets/missing",
    "/file%2Ejs",
    "/file%2eJS",
  ])("leaves %s as it is", (uri) => {
    expect(run(uri).uri).toBe(uri);
  });

  it("rewrites every path in the exported router", () => {
    const paths: string[] = [];
    const walk = (routes: typeof router.routes, parent: string) => {
      for (const route of routes) {
        let here = parent;
        if (route.path !== undefined) {
          const part = route.path.replace(/:[A-Za-z]+/g, "sample-id");
          here = `${parent.replace(/\/$/, "")}/${part.replace(/^\//, "")}`;
        }
        if (route.path !== undefined && route.children === undefined) paths.push(here);
        if (route.children) walk(route.children as typeof router.routes, here);
        else if (route.index) paths.push(parent);
      }
    };
    walk(router.routes, "");
    expect(paths).toContain("/sign-in");
    expect(paths).toContain("/groups/sample-id");
    expect(paths).toContain("/settings/users");
    for (const path of paths) {
      if (path === "/" || path === "") continue; // default_root_object serves the index route
      expect(run(path).uri, path).toBe("/index.html");
    }
  });
});
