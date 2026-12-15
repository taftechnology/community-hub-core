import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  isSafeReturnPath,
  RETURN_PATH_KEY,
  rememberReturnPath,
  takeReturnPath,
} from "./return-path";

const UUID = "3f2b8c1e-5d4a-4e7b-9c10-2a6d8e4f1b37";

beforeEach(() => {
  sessionStorage.clear();
});
afterEach(() => {
  sessionStorage.clear();
});

describe("isSafeReturnPath", () => {
  it.each([
    "/contacts",
    `/groups/${UUID}`,
    "/settings/security",
    "/engagement/events",
    "/forms",
    "/enquiries",
  ])("accepts %s", (path) => {
    expect(isSafeReturnPath(path)).toBe(true);
  });

  it.each([
    ["a protocol-relative address", "//evil.example"],
    ["a backslash address", "/\\evil"],
    ["a full address", "https://evil.example/x"],
    ["a query", "/contacts?q=x"],
    ["a fragment", "/contacts#x"],
    ["a parameter that is not a UUID", "/groups/not-a-uuid"],
    ["an unknown path", "/unknown"],
    ["the sign-in page", "/sign-in"],
    ["a path over 200 characters", `/${"a".repeat(200)}`],
    ["an empty string", ""],
  ])("refuses %s", (_name, path) => {
    expect(isSafeReturnPath(path)).toBe(false);
  });
});

describe("the stored path", () => {
  it("takes a good path and removes it", () => {
    rememberReturnPath("/contacts");
    expect(takeReturnPath()).toBe("/contacts");
    expect(sessionStorage.getItem(RETURN_PATH_KEY)).toBeNull();
  });

  it("removes a refused path too", () => {
    sessionStorage.setItem(RETURN_PATH_KEY, "//evil.example");
    expect(takeReturnPath()).toBeUndefined();
    expect(sessionStorage.getItem(RETURN_PATH_KEY)).toBeNull();
  });

  it("returns nothing when nothing is stored", () => {
    expect(takeReturnPath()).toBeUndefined();
  });

  it("drops a query or fragment passed in by mistake", () => {
    rememberReturnPath("/contacts?q=ada#top");
    expect(sessionStorage.getItem(RETURN_PATH_KEY)).toBe("/contacts");
  });
});
