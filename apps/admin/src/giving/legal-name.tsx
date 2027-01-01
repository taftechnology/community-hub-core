import { Alert } from "@community-hub/ui";
import { Link } from "react-router";

import { usePeopleAccess } from "../people-access";
import { holds } from "./gate";

export const LEGAL_NAME_TEXT = "Fill in your legal name before receipts can be sent or printed.";

/** What to fill in, and where: a link only for someone who may open Giving settings. */
export function LegalNameNotice() {
  const { access } = usePeopleAccess();
  return (
    <Alert variant="warning">
      {`${LEGAL_NAME_TEXT} It is under `}
      {holds(access, "giving.settings") ? (
        <Link className="underline" to="/giving/settings">
          Giving settings
        </Link>
      ) : (
        "Giving settings"
      )}
      .
    </Alert>
  );
}
