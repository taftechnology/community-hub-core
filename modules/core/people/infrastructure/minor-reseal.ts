/**
 * The columns of a child (a minor's row in app.persons) and of their life events that are sealed
 * under the child's household key, or indexed with the household's index key. A move re-seals
 * every one of them under the new family's key (spec Data; ADR 0021 point 7). The catalog test
 * fails when a bytea column of app.persons or app.life_events is missing from this constant.
 */
export const MINOR_RESEAL = {
  persons: {
    sealed: [
      "given_name_restricted",
      "family_name_restricted",
      "date_of_birth",
      "email",
      "phone",
      "gender",
      "address",
      "birth_year",
      "relationship",
    ],
    index: ["email_bidx", "phone_bidx"],
  },
  life_events: {
    sealed: ["event_type", "event_date", "place", "notes", "title"],
  },
} as const;
