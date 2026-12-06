import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type AnchorHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from "react";
import { buildRoutePath, parseRoute, type AppRoute } from "../core/routes.js";

interface RouterContextValue {
  route: AppRoute;
  pathname: string;
  navigate: (to: AppRoute | string, options?: { replace?: boolean }) => void;
}

const RouterContext = createContext<RouterContextValue | null>(null);

function readCurrentLocation(): { pathname: string; search: string } {
  return {
    pathname: window.location.pathname,
    search: window.location.search,
  };
}

export function RouterProvider({ children }: { children: ReactNode }) {
  const [loc, setLoc] = useState(readCurrentLocation);

  useEffect(() => {
    const onPopState = () => {
      setLoc(readCurrentLocation());
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = useCallback(
    (to: AppRoute | string, options?: { replace?: boolean }) => {
      const path = typeof to === "string" ? to : buildRoutePath(to);
      if (options?.replace) {
        window.history.replaceState(null, "", path);
      } else if (`${window.location.pathname}${window.location.search}` !== path) {
        window.history.pushState(null, "", path);
      }
      setLoc(readCurrentLocation());
      window.scrollTo({ top: 0 });
    },
    [],
  );

  const route = useMemo(
    () => parseRoute(loc.pathname, loc.search),
    [loc.pathname, loc.search],
  );

  const value = useMemo<RouterContextValue>(
    () => ({ route, pathname: loc.pathname, navigate }),
    [route, loc.pathname, navigate],
  );

  return (
    <RouterContext.Provider value={value}>{children}</RouterContext.Provider>
  );
}

export function useRouter(): RouterContextValue {
  const ctx = useContext(RouterContext);
  if (!ctx) {
    throw new Error("useRouter must be used inside RouterProvider");
  }
  return ctx;
}

export interface LinkProps
  extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href"> {
  to: AppRoute | string;
}

export function Link({ to, onClick, ...rest }: LinkProps) {
  const { navigate } = useRouter();
  const href = typeof to === "string" ? to : buildRoutePath(to);

  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e);
    if (
      e.defaultPrevented ||
      e.button !== 0 ||
      e.metaKey ||
      e.ctrlKey ||
      e.shiftKey ||
      e.altKey ||
      rest.target === "_blank"
    ) {
      return;
    }
    e.preventDefault();
    navigate(href);
  };

  return <a {...rest} href={href} onClick={handleClick} />;
}
