import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { setInviteToken } from "./invite-token";
import { handleSupportFragment } from "./support-handoff";
import "./index.css";

const root = document.getElementById("root");
if (root === null) {
  throw new Error("missing root");
}

// The emailed link carries the token in the fragment. Take it into memory and remove it from the
// address bar before the shell is loaded: createBrowserRouter captures the location when
// shell.tsx is evaluated, so the router must never see the token.
const INVITE_PREFIX = "#invite=";
if (window.location.hash.startsWith(INVITE_PREFIX)) {
  const token = window.location.hash.slice(INVITE_PREFIX.length);
  if (token !== "") {
    setInviteToken(token);
  }
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
}

// The ops console's link carries a one-time code in the fragment (an admin session). The fragment is
// removed before the router is loaded, as above, and the code is claimed before the shell starts, so
// the first list call is made with the session's token.
void handleSupportFragment()
  .then(() => import("./shell"))
  .then(({ Shell }) => {
    createRoot(root).render(
      <StrictMode>
        <Shell />
      </StrictMode>,
    );
  });
