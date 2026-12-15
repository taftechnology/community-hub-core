import { usePeopleAccess } from "./people-access";
import { ScreenTitle } from "./screen-title";

// The Enquiries screens arrive with the inbox: this page holds the route, the title and the access
// check, so the navigation entry has somewhere to go and a person without enquiries.view is told so.
export function EnquiriesPage() {
  const { access } = usePeopleAccess();
  return (
    <div className="flex flex-col gap-4">
      <ScreenTitle>Enquiries</ScreenTitle>
      {access.permissions["enquiries.view"] === true ? null : (
        <p>You do not have access to this page.</p>
      )}
    </div>
  );
}
