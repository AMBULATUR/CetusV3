/**
 * Key under which per-page data (patches, breakpoints, bookmarks, script scope) is stored.
 *
 * The scheme is part of the key for everything except https, so an http:// page can never address the data
 * saved for the https:// page with the same host and path. https keys keep the historic "host/path" form,
 * which keeps data saved by earlier versions reachable.
 *
 * An empty key means "nothing is stored or applied for this page".
 */
export function pageKeyFromUrl(raw: string, origin?: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return u.host + u.pathname;
    // about:blank / about:srcdoc inherit the origin of their creator, which the URL does not show. Without the
    // origin every site's frames would share one key. Opaque origins ("null") get no key at all.
    if (u.protocol === "about:") return origin && origin !== "null" ? `about:${u.pathname}@${origin}` : "";
    if (u.protocol === "data:") return "";
    return u.protocol + "//" + u.host + u.pathname;
  } catch {
    return raw;
  }
}

/** scope of a "this page only" script. No target = all pages; a target without a key must NOT widen to all pages. */
export function scriptScope(key: string | null): string {
  return key === null ? "*" : key || "no-origin-frame";
}
