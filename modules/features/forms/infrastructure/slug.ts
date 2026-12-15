/** A form slug from its title: lower case, hyphen separated, up to `max` characters, never empty. */
export function slugFromTitle(title: string, max = 70): string {
  const base = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "");
  return base.length === 0 ? "form" : base;
}

/** The nth candidate for a taken slug: `base`, `base-2`, `base-3`. */
export function slugCandidate(base: string, n: number): string {
  return n <= 1 ? base : `${base}-${n}`;
}
