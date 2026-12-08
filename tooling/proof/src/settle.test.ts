// @vitest-environment jsdom
import type { Page } from "@playwright/test";
import { afterEach, describe, expect, it, vi } from "vitest";

const order: string[] = [];

vi.mock("@axe-core/playwright", () => ({
  default: class {
    withTags() {
      return this;
    }
    options() {
      return this;
    }
    async analyze() {
      order.push("analyze");
      return { violations: [] };
    }
  },
}));

import { checkAxe, settleAnimations } from "./screens.js";

type Animation = { finished: Promise<unknown> };

function setAnimations(list: Animation[]): void {
  (document as unknown as { getAnimations: () => Animation[] }).getAnimations = () => list;
}

/** A page whose evaluate runs the given function in this document, as the browser would. */
function pageThatRuns(): Page {
  return {
    evaluate: async (fn: (arg: unknown) => unknown, arg: unknown) => {
      order.push("settle");
      return fn(arg);
    },
  } as unknown as Page;
}

afterEach(() => {
  order.length = 0;
  delete (document as unknown as { getAnimations?: unknown }).getAnimations;
  vi.useRealTimers();
});

describe("settleAnimations", () => {
  it("runs before axe analyses the page", async () => {
    setAnimations([]);
    await checkAxe(pageThatRuns());
    expect(order).toEqual(["settle", "analyze"]);
  });

  it("waits for a pending animation to finish", async () => {
    let finish: () => void = () => undefined;
    setAnimations([{ finished: new Promise<void>((resolve) => (finish = resolve)) }]);
    let done = false;
    const settled = settleAnimations(pageThatRuns()).then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(done).toBe(false);
    finish();
    await settled;
    expect(done).toBe(true);
  });

  it("stops waiting at the time cap and ignores a cancelled animation", async () => {
    setAnimations([
      { finished: new Promise(() => undefined) },
      { finished: Promise.reject(new Error("x")) },
    ]);
    vi.useFakeTimers();
    let done = false;
    const settled = settleAnimations(pageThatRuns()).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await settled;
    expect(done).toBe(true);
  });
});
