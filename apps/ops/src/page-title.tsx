import { createContext, useContext, useLayoutEffect, type ReactNode } from "react";

// The screen title is the one `h1` of a signed-in screen and lives in the top bar. A screen sets it
// here and renders no `h1` of its own.
type PageTitleContextValue = {
  title: string | undefined;
  setTitle: (title: string | undefined) => void;
};

const PageTitleContext = createContext<PageTitleContextValue | undefined>(undefined);

export function PageTitleProvider({
  value,
  children,
}: {
  value: PageTitleContextValue;
  children: ReactNode;
}) {
  return <PageTitleContext.Provider value={value}>{children}</PageTitleContext.Provider>;
}

/** The title now shown in the top bar, or undefined when no screen has set one. */
export function useCurrentPageTitle(): string | undefined {
  return useContext(PageTitleContext)?.title;
}

/** Set the top bar title for as long as the calling screen is mounted. */
export function usePageTitle(title: string): void {
  const context = useContext(PageTitleContext);
  const setTitle = context?.setTitle;
  useLayoutEffect(() => {
    if (!setTitle) {
      return;
    }
    setTitle(title);
    return () => {
      setTitle(undefined);
    };
  }, [setTitle, title]);
}

/** Move focus to the page title, as `useFocusHeading` does after navigation. */
export function focusPageTitle(): void {
  document.querySelector<HTMLHeadingElement>("h1")?.focus();
}
