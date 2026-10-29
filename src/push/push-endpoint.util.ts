/**
 * Is this a push-service URL a real browser would hand us?
 *
 * The server POSTs to whatever endpoint a subscription holds, every time a
 * notification fans out. "Any https URL" therefore let a signed-in user point
 * the server at an internal address or a raw IP and have it send requests
 * there on a loop — a blind SSRF. Browsers only ever subscribe through their
 * vendor's push service, so the endpoint's host must be one of those.
 *
 *   Chrome / Chromium     fcm.googleapis.com
 *   Firefox               updates.push.services.mozilla.com (and other *.push.services.mozilla.com)
 *   Safari                web.push.apple.com (and other *.push.apple.com)
 *   Edge (legacy WNS)     *.notify.windows.com
 *
 * Also refused: anything not https, a non-default port, and embedded
 * credentials — none of which a vendor endpoint ever carries.
 */
const EXACT_HOSTS = new Set(['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com']);
const HOST_SUFFIXES = ['.push.services.mozilla.com', '.notify.windows.com', '.push.apple.com'];

export function isAllowedPushEndpoint(endpoint: unknown): boolean {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port !== '' && url.port !== '443') return false;
  const host = url.hostname.toLowerCase();
  if (EXACT_HOSTS.has(host)) return true;
  return HOST_SUFFIXES.some((suffix) => host.endsWith(suffix) && host.length > suffix.length);
}
