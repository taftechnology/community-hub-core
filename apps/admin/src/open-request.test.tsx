import { act, cleanup, render } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type OpenRequest, parseOpenRequest, useOpenRequest } from "./open-request";

const ID = "00000000-0000-4000-8000-000000000001";
const OTHER_ID = "00000000-0000-4000-8000-000000000002";

afterEach(() => {
  cleanup();
});

describe("parseOpenRequest", () => {
  it("reads an open request for a UUID and a create request for true", () => {
    expect(parseOpenRequest({ open: ID })).toEqual({ kind: "open", id: ID });
    expect(parseOpenRequest({ open: ID.toUpperCase() })).toEqual({
      kind: "open",
      id: ID.toUpperCase(),
    });
    expect(parseOpenRequest({ create: true })).toEqual({ kind: "create" });
  });

  it("dash pin 22: a non-UUID id, both keys, a string and an empty state are not requests", () => {
    expect(parseOpenRequest({ open: "not-a-uuid" })).toBeNull();
    expect(parseOpenRequest({ open: "" })).toBeNull();
    expect(parseOpenRequest({ open: 42 })).toBeNull();
    expect(parseOpenRequest({ open: ID, create: true })).toBeNull();
    expect(parseOpenRequest({ open: ID, create: false })).toBeNull();
    expect(parseOpenRequest({ create: false })).toBeNull();
    expect(parseOpenRequest({ create: "true" })).toBeNull();
    expect(parseOpenRequest("open")).toBeNull();
    expect(parseOpenRequest(null)).toBeNull();
    expect(parseOpenRequest(undefined)).toBeNull();
    expect(parseOpenRequest([])).toBeNull();
    expect(parseOpenRequest({})).toBeNull();
  });
});

interface Props {
  readonly ready: boolean;
  readonly communityKey: string;
}

interface Probe {
  set: (next: Props) => void;
}

function ProbeScreen({
  probe,
  start,
  run,
}: {
  readonly probe: Probe;
  readonly start: Props;
  readonly run: (request: OpenRequest) => void;
}) {
  const [props, setProps] = useState(start);
  probe.set = setProps;
  useOpenRequest({ ready: props.ready, communityKey: props.communityKey, act: run });
  return <p>probe</p>;
}

interface Options {
  readonly state?: unknown;
  readonly ready?: boolean;
  readonly communityKey?: string;
  readonly strict?: boolean;
}

function renderProbe(options: Options = {}) {
  const run = vi.fn<(request: OpenRequest) => void>();
  const probe: Probe = { set: () => undefined };
  const router = createMemoryRouter(
    [
      {
        path: "/probe",
        element: (
          <ProbeScreen
            probe={probe}
            start={{ ready: options.ready ?? true, communityKey: options.communityKey ?? "a|1" }}
            run={run}
          />
        ),
      },
      { path: "*", element: <div>Elsewhere</div> },
    ],
    {
      initialEntries: [
        {
          pathname: "/probe",
          search: "?tab=2",
          hash: "#top",
          state: options.state === undefined ? null : options.state,
        },
      ],
    },
  );
  const tree = <RouterProvider router={router} />;
  render(options.strict === true ? <StrictMode>{tree}</StrictMode> : tree);
  return {
    router,
    run,
    update(next: Props) {
      act(() => {
        probe.set(next);
      });
    },
  };
}

describe("useOpenRequest", () => {
  it("acts once with the request and clears the state with a replace that keeps the address", async () => {
    const { router, run } = renderProbe({ state: { open: ID } });
    await act(async () => {});
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({ kind: "open", id: ID });
    expect(router.state.location.state).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
    expect(router.state.location.pathname).toBe("/probe");
    expect(router.state.location.search).toBe("?tab=2");
    expect(router.state.location.hash).toBe("#top");
  });

  it("passes a create request to act", async () => {
    const { run } = renderProbe({ state: { create: true } });
    await act(async () => {});
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({ kind: "create" });
  });

  it("dash pin 23: after acting the state is null and the last action is REPLACE", async () => {
    const { router, run } = renderProbe({ state: { open: ID } });
    await act(async () => {});
    expect(run).toHaveBeenCalledTimes(1);
    expect(router.state.location.state).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("acts once under StrictMode, which runs the effects twice", async () => {
    const { run, router } = renderProbe({ state: { open: ID }, strict: true });
    await act(async () => {});
    expect(run).toHaveBeenCalledTimes(1);
    expect(router.state.location.state).toBeNull();
  });

  it("does nothing until ready, then acts once", async () => {
    const { router, run, update } = renderProbe({
      state: { open: ID },
      ready: false,
    });
    await act(async () => {});
    expect(run).not.toHaveBeenCalled();
    expect(router.state.location.state).toEqual({ open: ID });
    update({ ready: true, communityKey: "a|1" });
    await act(async () => {});
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith({ kind: "open", id: ID });
    expect(router.state.location.state).toBeNull();
  });

  it("dash pin 23: a community switched before ready gives no call and clears the state", async () => {
    const { router, run, update } = renderProbe({
      state: { open: ID },
      ready: false,
      communityKey: "a|1",
    });
    await act(async () => {});
    update({ ready: false, communityKey: "b|2" });
    update({ ready: true, communityKey: "b|2" });
    await act(async () => {});
    expect(run).not.toHaveBeenCalled();
    expect(router.state.location.state).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("an empty community key is not a change: the first community chosen after it still acts", async () => {
    const { run, router, update } = renderProbe({
      state: { open: ID },
      ready: false,
      communityKey: "",
    });
    await act(async () => {});
    update({ ready: false, communityKey: "a|1" });
    update({ ready: true, communityKey: "a|1" });
    await act(async () => {});
    expect(run).toHaveBeenCalledTimes(1);
    expect(router.state.location.state).toBeNull();
  });

  it("leaves a state that is not a request alone", async () => {
    const { router, run } = renderProbe({ state: { open: "not-a-uuid" } });
    await act(async () => {});
    expect(run).not.toHaveBeenCalled();
    expect(router.state.location.state).toEqual({ open: "not-a-uuid" });
    expect(router.state.historyAction).toBe("POP");
  });

  it("does not act for a second request that arrives after the first was handled", async () => {
    const { router, run } = renderProbe({ state: { open: ID } });
    await act(async () => {});
    await act(async () => {
      await router.navigate("/probe", { state: { open: OTHER_ID }, replace: true });
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenLastCalledWith({ kind: "open", id: OTHER_ID });
    expect(router.state.location.state).toBeNull();
  });
});
