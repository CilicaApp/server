/**
 * A tiny client-side router: the path picks the page, links swap pages without a reload, and the
 * back button works. The server serves the same document at every page path.
 */
import { type MouseEvent, useEffect, useState } from "react";

const CHANGE = "cilica:navigate";

/**
 * Paths these pages don't render, so going there loads a new document: the web build's, and the
 * server's root, which redirects by who's signed in.
 */
const ELSEWHERE = ["/", "/unlock", "/start-over"];

/** Goes to a same-origin path. `replace` keeps it out of the back history. */
export function navigate(path: string, { replace = false } = {}): void {
  if (ELSEWHERE.includes(new URL(path, location.origin).pathname)) {
    if (replace) location.replace(path);
    else location.assign(path);
    return;
  }
  if (replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  window.dispatchEvent(new Event(CHANGE));
  window.scrollTo(0, 0);
}

/** The current location, updated on navigation and on back and forward. */
export function useLocation(): { path: string; params: URLSearchParams } {
  const read = () => ({
    path: location.pathname,
    params: new URLSearchParams(location.search),
  });
  const [current, setCurrent] = useState(read);

  useEffect(() => {
    const update = () => setCurrent(read());
    window.addEventListener("popstate", update);
    window.addEventListener(CHANGE, update);
    return () => {
      window.removeEventListener("popstate", update);
      window.removeEventListener(CHANGE, update);
    };
  }, []);

  return current;
}

/** Click handler for in-app links: plain clicks navigate in place, modified clicks behave normally. */
export function followLink(event: MouseEvent<HTMLAnchorElement>): void {
  if (
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return;
  }
  event.preventDefault();
  navigate(event.currentTarget.getAttribute("href") ?? "/");
}
