function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/**
 * "Times in <zone>", shown on the Notice Board, Events and Enquiries screens for every member of
 * staff using them, when the community has saved a time zone that differs from this browser's.
 * The zone comes from the screen's own list answer, so it needs no permission of its own.
 */
export function ZoneNote({ zone }: { zone: string | null }) {
  if (zone === null || zone === browserZone()) {
    return null;
  }
  return (
    <p className="m-0 text-sm text-muted-foreground" data-testid="zone-note">
      Times in {zone.replaceAll("_", " ")}
    </p>
  );
}
