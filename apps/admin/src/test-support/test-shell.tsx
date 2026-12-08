import { RouterProvider } from "react-router";

import { useCommunity } from "../community";
import { router, ShellProviders } from "../shell";

// The shell with one extra, hidden control per listed community. The admin has no field to type a
// community into any more, and its switcher returns to the Dashboard. A test that changes community
// while a screen stays where it is (a pending answer from the community that was left, a write that
// finishes after a switch) picks one with `chooseCommunity` from `./communities-list`.
export function ChooseCommunityControls() {
  const { communities, setSlug } = useCommunity();
  return (
    <div hidden>
      {communities.map((community) => (
        <button
          key={community.id}
          type="button"
          aria-label={`Choose ${community.slug}`}
          onClick={() => {
            setSlug(community.slug);
          }}
        />
      ))}
    </div>
  );
}

export function TestShell() {
  return (
    <ShellProviders>
      <ChooseCommunityControls />
      <RouterProvider router={router} />
    </ShellProviders>
  );
}
