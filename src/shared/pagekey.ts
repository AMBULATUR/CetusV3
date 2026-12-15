/**
 * Key under which per-page data (patches, breakpoints, bookmarks, script scope) is stored.
 *
 * The scheme is part of the key for everything except https, so an http:// page can never address the data
 * saved for the https:// page with the same host and path. https keys keep the historic "host/path" form,
 * which keeps data saved by earlier versions reachable.
 */
export function pageKeyFromUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return u.host + u.pathname;
    return u.protocol + "//" + u.host + u.pathname;
  } catch {
    return raw;
  }
}
