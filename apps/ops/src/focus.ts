import { useEffect } from "react";
import { useLocation } from "react-router";

import { useCurrentPageTitle } from "./page-title.js";

export function useFocusHeading(key?: unknown): void {
  const location = useLocation();
  // The title sits in the top bar and is set by the screen's layout effect, so the heading may carry
  // the previous text when this effect first runs. Running again once the title is set keeps focus
  // on the heading with its final text.
  const title = useCurrentPageTitle();

  useEffect(() => {
    const h1 = document.querySelector<HTMLHeadingElement>("h1");
    if (h1) {
      h1.focus();
    }
  }, [location.pathname, location.hash, key, title]);
}
