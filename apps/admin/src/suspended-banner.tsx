import { Alert } from "@community-hub/ui";

import { useCommunity } from "./community";
import { usePeopleAccess } from "./people-access";
import { useCommunitySuspendedHere } from "./suspended-communities";

// Shown while the community in view is suspended. The capabilities answer says so when a screen
// loads; a write refused with 423 says so when the suspension began after that. It gives no reason
// and no person to contact beyond Community Hub support: the reason stays with support.
export function SuspendedBanner() {
  const { slug } = useCommunity();
  const { access } = usePeopleAccess();
  const refused = useCommunitySuspendedHere(slug);
  if (!access.suspended && !refused) {
    return null;
  }
  return (
    <Alert live="polite" variant="warning">
      This community is suspended. You can view everything, but changes are turned off. Contact
      Community Hub support.
    </Alert>
  );
}
