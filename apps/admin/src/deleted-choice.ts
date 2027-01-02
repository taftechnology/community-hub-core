import { useState } from "react";

/**
 * Whether a screen's status filter is on "Deleted". Changing community puts it back, before
 * anything is drawn for the new one.
 */
export function useDeletedChoice(slug: string): [boolean, (on: boolean) => void] {
  const [chosen, setChosen] = useState({ slug, on: false });
  if (chosen.slug !== slug) {
    setChosen({ slug, on: false });
  }
  return [
    chosen.slug === slug && chosen.on,
    (on) => {
      setChosen({ slug, on });
    },
  ];
}
