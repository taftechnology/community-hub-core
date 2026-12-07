/** Public-class bulletin columns. The projection test ties this list to the manifest. */
export const PUBLIC_BULLETIN_COLUMNS = [
  "title",
  "body_html",
  "publish_date",
  "published_at",
] as const;

/**
 * Columns read only to build or filter the public item: the opaque id, the kind, the copy's key
 * and the status. None of them is returned as it is stored.
 */
export const PUBLIC_BULLETIN_STRUCTURAL_COLUMNS = [
  "id",
  "kind",
  "public_object_key",
  "status",
] as const;

export interface BulletinSourceRow {
  readonly id: string;
  readonly title: string;
  readonly kind: "pdf" | "text";
  readonly body_html: string | null;
  readonly status: string;
  readonly publish_date: string;
  readonly published_at: Date | null;
  readonly public_object_key: string | null;
}

export interface PublicBulletin {
  readonly id: string;
  readonly title: string;
  readonly date: string;
  readonly publishedAt: string;
  readonly kind: "pdf" | "text";
  readonly pdfUrl?: string;
  readonly html?: string;
}

/**
 * The `engagement.bulletins` collection: published bulletins only, built field by field. A row is
 * never spread, so a new column cannot reach the open web by accident.
 */
export function toPublicBulletins(
  rows: readonly BulletinSourceRow[],
  baseUrl: string,
): PublicBulletin[] {
  const base = baseUrl.replace(/\/+$/, "");
  const items: { item: PublicBulletin; date: string; at: number }[] = [];
  for (const row of rows) {
    if (row.status !== "published" || row.published_at === null) {
      continue;
    }
    const common = {
      id: row.id,
      title: row.title,
      date: row.publish_date,
      publishedAt: row.published_at.toISOString(),
    };
    let item: PublicBulletin;
    if (row.kind === "pdf") {
      if (row.public_object_key === null) {
        // Never list a bulletin without its public copy.
        continue;
      }
      item = { ...common, kind: "pdf", pdfUrl: `${base}/${row.public_object_key}` };
    } else {
      item = { ...common, kind: "text", html: row.body_html ?? "" };
    }
    items.push({ item, date: row.publish_date, at: row.published_at.getTime() });
  }
  items.sort((a, b) => (a.date === b.date ? b.at - a.at : a.date < b.date ? 1 : -1));
  return items.map((entry) => entry.item);
}
