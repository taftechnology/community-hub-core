const LABEL = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The part of the address a community chooses: 3 to 63 letters, digits and single hyphens. */
export function isWebsiteLabel(value: string): boolean {
  return value.length >= 3 && value.length <= 63 && LABEL.test(value) && !/^[0-9]+$/.test(value);
}
