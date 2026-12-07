import { toCsv } from "@community-hub/kernel/csv";

import type { BulletinRow, BulletinStatus } from "./bulletins-api";

export const CSV_HEADER = ["Title", "Status", "Publish Date", "Views", "Downloads", "Author"];

export const STATUS_LABELS: Readonly<Record<BulletinStatus, string>> = {
  draft: "Draft",
  scheduled: "Scheduled",
  published: "Published",
  archived: "Archived",
};

/** The six columns of Laravel's export. The escaping rule is the one Groups uses. */
export function bulletinsCsv(rows: readonly BulletinRow[]): string {
  return toCsv([
    CSV_HEADER,
    ...rows.map((row) => [
      row.title,
      STATUS_LABELS[row.status],
      row.publishDate,
      String(row.views),
      String(row.downloads),
      row.author,
    ]),
  ]);
}
