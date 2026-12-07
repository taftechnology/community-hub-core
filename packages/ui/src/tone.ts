/**
 * The ten decorative tones, in token order. Each key has a `tone-<key>-tint` and a
 * `tone-<key>-ink` colour token. Class names are written out in full so Tailwind can see them.
 */
export const TONE_KEYS = [
  "blue",
  "green",
  "orange",
  "violet",
  "pink",
  "fuchsia",
  "teal",
  "amber",
  "rose",
  "cyan",
] as const;

export type ToneKey = (typeof TONE_KEYS)[number];

export const TONE_NAMES: Record<ToneKey, string> = {
  blue: "Blue",
  green: "Green",
  orange: "Orange",
  violet: "Violet",
  pink: "Pink",
  fuchsia: "Fuchsia",
  teal: "Teal",
  amber: "Amber",
  rose: "Rose",
  cyan: "Cyan",
};

/** Tint fill with ink text, border and mark. */
export const TONE_CLASSES: Record<ToneKey, string> = {
  blue: "bg-tone-blue-tint text-tone-blue-ink border-tone-blue-ink",
  green: "bg-tone-green-tint text-tone-green-ink border-tone-green-ink",
  orange: "bg-tone-orange-tint text-tone-orange-ink border-tone-orange-ink",
  violet: "bg-tone-violet-tint text-tone-violet-ink border-tone-violet-ink",
  pink: "bg-tone-pink-tint text-tone-pink-ink border-tone-pink-ink",
  fuchsia: "bg-tone-fuchsia-tint text-tone-fuchsia-ink border-tone-fuchsia-ink",
  teal: "bg-tone-teal-tint text-tone-teal-ink border-tone-teal-ink",
  amber: "bg-tone-amber-tint text-tone-amber-ink border-tone-amber-ink",
  rose: "bg-tone-rose-tint text-tone-rose-ink border-tone-rose-ink",
  cyan: "bg-tone-cyan-tint text-tone-cyan-ink border-tone-cyan-ink",
};
