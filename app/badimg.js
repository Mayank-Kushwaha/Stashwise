// Remembers preview images and icons that failed to load (blocked by the site's
// Cross-Origin-Resource-Policy, 403, gone…) so cards show the placeholder straight away instead of
// requesting them again on every visit. Kept on this device only; each entry is retried after 7 days.
import { get, set } from '../core/kv.js';
import { imgSrc } from '../core/util.js';

const KEY = 'badimg', TTL = 7 * 864e5;
const bad = new Map();
let timer;

export async function load() {
  const now = Date.now();
  for (const [u, t] of Object.entries(await get(KEY) || {})) if (now - t < TTL) bad.set(u, t);
}

/** The address to load for a stored image URL, or '' to show the placeholder instead:
 *  private/localhost addresses are never loaded, http is requested as https, and known failures are skipped.
 *  Covers images saved by older versions too. */
export const src = u => { const s = imgSrc(u); return s && !bad.has(s) ? s : ''; };

/** Record a failed image. Ignored while offline, since then every image fails. */
export function mark(u) {
  if (!u || bad.has(u) || !/^https?:/i.test(u) || navigator.onLine === false) return;
  bad.set(u, Date.now());
  clearTimeout(timer);
  timer = setTimeout(() => set({ [KEY]: Object.fromEntries(bad) }), 800); // one write for a burst of failures
}
