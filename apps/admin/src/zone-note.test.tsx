import { render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ZoneNote } from "./zone-note";

afterEach(() => {
  vi.restoreAllMocks();
});

function browserIs(zone: string) {
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
    timeZone: zone,
  } as Intl.ResolvedDateTimeFormatOptions);
}

describe("ZoneNote", () => {
  it("shows the community's zone when it differs from the browser's", () => {
    browserIs("Australia/Sydney");
    const view = render(<ZoneNote zone="Australia/Perth" />);
    expect(view.getByText("Times in Australia/Perth")).toBeTruthy();
  });

  it("writes underscores as spaces", () => {
    browserIs("Australia/Sydney");
    const view = render(<ZoneNote zone="America/New_York" />);
    expect(view.getByText("Times in America/New York")).toBeTruthy();
  });

  it("shows nothing when the zones match or none is saved", () => {
    browserIs("Australia/Sydney");
    expect(render(<ZoneNote zone="Australia/Sydney" />).container.textContent).toBe("");
    expect(render(<ZoneNote zone={null} />).container.textContent).toBe("");
  });
});
