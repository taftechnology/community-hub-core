import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ZoneNote } from "./zone-note";

const info = vi.hoisted(() => ({ getCommunityInfo: vi.fn() }));
vi.mock("./community-info-api", () => info);
const access = vi.hoisted(() => ({ manage: true }));
vi.mock("./people-access", () => ({
  usePeopleAccess: () => ({ access: { permissions: { "settings.manage": access.manage } } }),
}));

function answer(zone: string | null) {
  info.getCommunityInfo.mockResolvedValue({
    kind: "ok",
    data: { profile: zone === null ? null : { timeZone: zone }, opsName: null },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  info.getCommunityInfo.mockReset();
  access.manage = true;
});

describe("ZoneNote", () => {
  it("reads nothing for a person without settings.manage", async () => {
    access.manage = false;
    answer("Australia/Perth");
    const view = render(<ZoneNote communitySlug="parish" />);
    await Promise.resolve();
    expect(info.getCommunityInfo).not.toHaveBeenCalled();
    expect(view.container.textContent).toBe("");
  });

  it("shows the community's zone when it differs from the browser's", async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
      timeZone: "Australia/Sydney",
    } as Intl.ResolvedDateTimeFormatOptions);
    answer("Australia/Perth");
    render(<ZoneNote communitySlug="parish" />);
    expect(await screen.findByText("Times in Australia/Perth")).toBeTruthy();
  });

  it("shows nothing when the zones match, when none is saved, and when the read is refused", async () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
      timeZone: "Australia/Sydney",
    } as Intl.ResolvedDateTimeFormatOptions);
    answer("Australia/Sydney");
    const same = render(<ZoneNote communitySlug="parish" />);
    await waitFor(() => {
      expect(info.getCommunityInfo).toHaveBeenCalled();
    });
    expect(same.container.textContent).toBe("");
    same.unmount();

    answer(null);
    const none = render(<ZoneNote communitySlug="parish" />);
    await waitFor(() => {
      expect(info.getCommunityInfo).toHaveBeenCalledTimes(2);
    });
    expect(none.container.textContent).toBe("");
    none.unmount();

    info.getCommunityInfo.mockResolvedValue({ kind: "failed", status: 403 });
    const refused = render(<ZoneNote communitySlug="parish" />);
    await waitFor(() => {
      expect(info.getCommunityInfo).toHaveBeenCalledTimes(3);
    });
    expect(refused.container.textContent).toBe("");
  });
});
