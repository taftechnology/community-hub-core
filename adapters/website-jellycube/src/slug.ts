/**
 * The address of an item. It is the item's id for now, which never changes. The readable
 * addresses that come with the first website change these two functions only.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Mass times are one item, so their address is fixed. */
export const SERVICE_TIMES_SLUG = "service-times";

export function slugFromId(id: string): string {
  return id.toLowerCase();
}

/** The id an address stands for, or null when it can't be one: that item is not found. */
export function idFromSlug(slug: string): string | null {
  return UUID.test(slug) ? slug : null;
}
