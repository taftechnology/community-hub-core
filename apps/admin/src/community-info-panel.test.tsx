import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import axe from "axe-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CommunityInfoPanel, zoneChoices } from "./community-info-panel";
import type { InfoProfile } from "./community-info-api";

const info = vi.hoisted(() => ({ getCommunityInfo: vi.fn(), saveCommunityInfo: vi.fn() }));
vi.mock("./community-info-api", async (original) => ({
  ...(await original<typeof import("./community-info-api")>()),
  ...info,
}));
const upload = vi.hoisted(() => ({
  requestUpload: vi.fn(),
  sendToStore: vi.fn(),
  completeUpload: vi.fn(),
}));
vi.mock("./file-upload", async (original) => ({
  ...(await original<typeof import("./file-upload")>()),
  ...upload,
}));
const state = vi.hoisted(() => ({ manage: true }));
vi.mock("./people-access", () => ({
  usePeopleAccess: () => ({ access: { permissions: { "settings.manage": state.manage } } }),
}));
vi.mock("./community", () => ({ useCommunity: () => ({ slug: "parish", version: 1 }) }));

const PROFILE: InfoProfile = {
  siteTitle: "St Example",
  siteDescription: null,
  denomination: "Catholic",
  missionStatement: null,
  description: null,
  physicalAddress: null,
  mailingAddress: null,
  phone: "02 5550 0100",
  emergencyPhone: null,
  fax: null,
  generalEmail: null,
  website: null,
  timeZone: "Australia/Perth",
  logoFileId: null,
  logoUrl: null,
  version: 3,
  updatedAt: "2026-12-01T00:00:00.000Z",
};

function read(profile: InfoProfile | null, opsName: string | null = "Example Parish") {
  info.getCommunityInfo.mockResolvedValue({ kind: "ok", data: { profile, opsName } });
}

beforeEach(() => {
  state.manage = true;
});
afterEach(() => {
  cleanup();
  info.getCommunityInfo.mockReset();
  info.saveCommunityInfo.mockReset();
  upload.requestUpload.mockReset();
  upload.sendToStore.mockReset();
  upload.completeUpload.mockReset();
});

describe("CommunityInfoPanel", () => {
  it("shows nothing and reads nothing without settings.manage", async () => {
    state.manage = false;
    const view = render(<CommunityInfoPanel />);
    await act(async () => {});
    expect(info.getCommunityInfo).not.toHaveBeenCalled();
    expect(view.container.textContent).toBe("");
  });

  it("shows the saved details with Not set for empty fields", async () => {
    read(PROFILE);
    render(<CommunityInfoPanel />);
    expect(await screen.findByText("St Example")).toBeTruthy();
    expect(screen.getByText("Catholic")).toBeTruthy();
    expect(screen.getAllByText("Not set").length).toBeGreaterThan(3);
  });

  it("offers Add details on first use, starting the Site Title from the ops name", async () => {
    read(null);
    render(<CommunityInfoPanel />);
    expect(await screen.findByText("No community information yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Add details" }));
    expect((screen.getByLabelText("Site Title") as HTMLInputElement).value).toBe("Example Parish");
    expect(screen.getByText(/Use the office's details, not a person's/)).toBeTruthy();
    expect(screen.getByText(/Do not use a photo of a child/)).toBeTruthy();
  });

  it("says the four contact fields show in the Parish Hub app", async () => {
    read(PROFILE);
    render(<CommunityInfoPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit details" }));
    expect(screen.getByText("These show in the Parish Hub app.")).toBeTruthy();
  });

  it("shows each field error beside its field and keeps the values", async () => {
    read(PROFILE);
    info.saveCommunityInfo.mockResolvedValue({
      kind: "invalid",
      fields: { generalEmail: "Enter a valid email address" },
    });
    render(<CommunityInfoPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit details" }));
    fireEvent.change(screen.getByLabelText("General email"), { target: { value: "nope" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Enter a valid email address")).toBeTruthy();
    expect((screen.getByLabelText("General email") as HTMLInputElement).value).toBe("nope");
    expect(info.saveCommunityInfo.mock.calls[0]?.[1]).toMatchObject({ version: 3 });
  });

  it("says so on a version conflict and reloads on request", async () => {
    read(PROFILE);
    info.saveCommunityInfo.mockResolvedValue({ kind: "conflict" });
    render(<CommunityInfoPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit details" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    const notice = await screen.findByText(
      "Someone else changed these details. Reload to see their changes.",
    );
    // The message sits beside the Save button and takes focus, so it is in view on a long form.
    const saveRow = screen.getByRole("button", { name: "Save" }).parentElement;
    expect(saveRow?.previousElementSibling?.contains(notice)).toBe(true);
    expect(document.activeElement?.contains(notice)).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => {
      expect(info.getCommunityInfo).toHaveBeenCalledTimes(2);
    });
  });

  it("tells the person the website may start with http:// or https://", async () => {
    read(PROFILE);
    render(<CommunityInfoPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit details" }));
    expect(screen.getByText("Starts with http:// or https://")).toBeTruthy();
  });

  it("keeps the values after a failed save, and shows the saved view after a good one", async () => {
    read(PROFILE);
    info.saveCommunityInfo.mockResolvedValueOnce({ kind: "failed", status: 500 });
    render(<CommunityInfoPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit details" }));
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "02 5550 0199" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("The details could not be saved. Try again.")).toBeTruthy();
    expect((screen.getByLabelText("Phone") as HTMLInputElement).value).toBe("02 5550 0199");
    info.saveCommunityInfo.mockResolvedValueOnce({
      kind: "ok",
      data: { ...PROFILE, phone: "02 5550 0199", version: 4 },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("02 5550 0199")).toBeTruthy();
  });

  it("offers Retry when the read fails", async () => {
    info.getCommunityInfo.mockResolvedValueOnce({ kind: "failed", status: 500 });
    read(PROFILE);
    render(<CommunityInfoPanel />);
    expect(await screen.findByText("The community information could not be loaded.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("St Example")).toBeTruthy();
  });

  it("rejects a wrong or oversized logo in the browser, before any request", async () => {
    read(PROFILE);
    render(<CommunityInfoPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit details" }));
    const input = screen.getByLabelText("Logo file");
    fireEvent.change(input, {
      target: { files: [new File(["x"], "a.gif", { type: "image/gif" })] },
    });
    expect(await screen.findByText("The logo must be a PNG, JPEG or WebP image")).toBeTruthy();
    const big = new File([new Uint8Array(2_097_153)], "big.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [big] } });
    expect(await screen.findByText("The logo must be 2 MB or smaller")).toBeTruthy();
    expect(upload.requestUpload).not.toHaveBeenCalled();
  });

  it("uploads a logo with the community_logo purpose and saves its file id", async () => {
    read(PROFILE);
    upload.requestUpload.mockResolvedValue({
      kind: "ok",
      data: { uploadId: "u1", url: "https://store.test", fields: {} },
    });
    upload.sendToStore.mockReturnValue({ result: Promise.resolve("sent"), cancel: vi.fn() });
    upload.completeUpload.mockResolvedValue({ kind: "ok", data: { fileId: "f1" } });
    URL.createObjectURL = vi.fn(() => "blob:logo");
    info.saveCommunityInfo.mockResolvedValue({ kind: "ok", data: PROFILE });
    render(<CommunityInfoPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit details" }));
    fireEvent.change(screen.getByLabelText("Logo file"), {
      target: { files: [new File(["x"], "l.png", { type: "image/png" })] },
    });
    expect(await screen.findByRole("button", { name: "Replace logo" })).toBeTruthy();
    expect(upload.requestUpload.mock.calls[0]?.[2]).toBe("community_logo");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(info.saveCommunityInfo.mock.calls[0]?.[1]).toMatchObject({ logoFileId: "f1" });
    });
  }, 20_000);

  it("removes a logo by saving a null file id", async () => {
    read({ ...PROFILE, logoFileId: "f9", logoUrl: "https://cdn.test/l.png" });
    info.saveCommunityInfo.mockResolvedValue({ kind: "ok", data: PROFILE });
    render(<CommunityInfoPanel />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit details" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove logo" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(info.saveCommunityInfo.mock.calls[0]?.[1]).toMatchObject({ logoFileId: null });
    });
  });

  it("lists Australian zones first and always includes the saved zone", () => {
    const zones = zoneChoices(["Pacific/Nowhere"]);
    expect(zones.slice(0, 2)).toEqual(["Australia/Sydney", "Australia/Melbourne"]);
    expect(zones).toContain("Pacific/Nowhere");
  });

  it("passes axe in the read view and the form", async () => {
    read(PROFILE);
    const view = render(<CommunityInfoPanel />);
    await screen.findByText("St Example");
    expect((await axe.run(view.container)).violations).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Edit details" }));
    expect((await axe.run(view.container)).violations).toEqual([]);
  }, 20_000);
});
