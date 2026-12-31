// Desktop extension only: reads the caption of reels that were shared from the phone with just a link.
// Gemini can't open Instagram (it blocks Google's fetcher), and the phone web app can't read other
// sites at all. The extension can, with permission for instagram.com:
//   1. fetch the public embed page (/embed/captioned/) and the reel page's preview tags, no cookies;
//   2. if that has no caption, open the reel in a muted background tab and read it like a visit would.
// The caption then goes through the normal reel analysis and syncs back to every device.
import { X, sleep } from './util.js';
import { getReels, saveReel, extractReel, needsCaption, markCaptionTry, reelUrl, isReel, setCaptionReader } from './reels.js';
import { getCfg } from './kv.js';

export const IG = { origins: ['https://*.instagram.com/*'] };
export const canRead = async () => !!X?.permissions && X.permissions.contains(IG).catch(() => false);
export const askRead = () => X.permissions.request(IG); // must be called from a click

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
const unent = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e.toLowerCase()] ?? m);
const strip = h => unent(h.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/[ \t]+/g, ' ').trim();
// Attribute value in either quote style (a caption in content="…" can contain apostrophes).
const attr = (tag, n) => { const m = tag.match(new RegExp(`\\s${n}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')); return m ? m[1] ?? m[2] : null; };
const metaOf = (html, n) => {
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    if ((attr(tag, 'property') || attr(tag, 'name') || '').toLowerCase() === n) return unent(attr(tag, 'content') || '');
  }
  return '';
};

/** Caption and creator from Instagram's preview text: 'user on Instagram: "…"' or '… - user on Dec 1: "…"'. */
export function fromPreview(...texts) {
  for (const s of texts) {
    const m = String(s || '').match(/:\s*["“]([\s\S]{8,}?)["”]\s*\.?\s*$/);
    if (m) return { caption: m[1].trim(), by: s.match(/(?:^|- )([A-Za-z0-9._]{2,30}) on /)?.[1] || '' };
  }
  return null;
}

/** Caption from the embed page: the rendered <div class="Caption"><a class="CaptionUsername">user</a> text</div>,
 *  or the post data the page embeds as JSON (edge_media_to_caption), which newer embeds use instead. */
export function fromEmbed(html) {
  const blk = html.match(/class=["']Caption["'][^>]*>([\s\S]*?)(?:<div[^>]+class=["']CaptionComments|<\/div>)/i)?.[1];
  if (blk) {
    const by = strip(blk.match(/class=["']CaptionUsername["'][^>]*>([\s\S]*?)<\/a>/i)?.[1] || '');
    const caption = strip(blk.replace(/<a[^>]+class=["']CaptionUsername["'][\s\S]*?<\/a>/i, ''));
    if (caption.length > 8) return { caption, by };
  }
  // JSON may itself sit inside a JS string, with its quotes escaped once more.
  let s = html;
  if (s.includes('\\"edge_media_to_caption')) s = s.replace(/\\\\/g, '\u0000').replace(/\\"/g, '"').replace(/\u0000/g, '\\');
  const m = s.match(/"edge_media_to_caption"\s*:\s*\{\s*"edges"\s*:\s*\[\s*\{\s*"node"\s*:\s*\{\s*"text"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (!m) return null;
  let caption;
  try { caption = JSON.parse(`"${m[1]}"`).trim(); } catch { return null; }
  const by = s.match(/"owner"\s*:\s*\{[^}]*?"username"\s*:\s*"([\w.]{2,30})"/)?.[1] || '';
  return caption.length > 8 ? { caption, by } : null;
}

const get = async url => {
  const r = await fetch(url, { credentials: 'omit', redirect: 'follow', signal: AbortSignal.timeout(15000) });
  return { url: r.url, ok: r.ok, html: r.ok ? (await r.text()).slice(0, 600000) : '' };
};

/** Resolve a reel URL (share links redirect) and read its caption without opening a tab. */
async function viaFetch(url) {
  const page = await get(url.replace('/reels/', '/reel/')).catch(() => null);
  // A login redirect loses the reel address; fall back to the saved one.
  const real = reelUrl(page?.url) || reelUrl(url);
  const id = real.match(/\/(?:reels|p|tv)\/([\w-]+)/)?.[1];
  const thumb = page?.html ? metaOf(page.html, 'og:image') : '';
  const meta = page?.html && fromPreview(metaOf(page.html, 'og:description'), metaOf(page.html, 'og:title'));
  if (meta) return { ...meta, thumb, real };
  if (!id) return { real, thumb };
  const emb = await get(`https://www.instagram.com/${real.includes('/p/') ? 'p' : 'reel'}/${id}/embed/captioned/`).catch(() => null);
  const e = emb?.html && fromEmbed(emb.html);
  return e ? { ...e, thumb, real } : { real, thumb };
}

/** Last resort: open the reel in a muted background tab (uses the browser's Instagram login, if any). */
async function viaTab(url) {
  if (!X?.tabs?.create || !X.scripting) return null;
  let id;
  try {
    ({ id } = await X.tabs.create({ url, active: false }));
    X.tabs.update(id, { muted: true }).catch(() => {});
    for (let i = 0; i < 40; i++) { await sleep(500); if ((await X.tabs.get(id)).status === 'complete') break; }
    await sleep(1500);
    const [{ result }] = await X.scripting.executeScript({ target: { tabId: id }, func: extractReel, world: 'MAIN' });
    return result || null;
  } catch { return null; }
  finally { if (id != null) X.tabs.remove(id).catch(() => {}); }
}

const LOGIN = /\b(log ?in|sign ?up|create an account)\b.{0,60}\b(instagram|see (photos|more))|^see instagram photos/i;
let busy = false;
/** Read captions for reels that need one. ids = specific reels (manual), else up to `max` due ones. */
export async function readCaptions({ ids, max = 3 } = {}) {
  if (busy || !(await canRead())) return 0;
  busy = true;
  let n = 0;
  try {
    const c = await getCfg(), map = await getReels();
    const list = ids ? ids.map(i => map[i]).filter(r => r && !r.del) : Object.values(map).filter(r => needsCaption(r)).slice(0, max);
    for (const r of list) {
      let got = await viaFetch(r.url).catch(() => null);
      if (!got?.caption) {
        const t = await viaTab((got?.real || r.url).replace('/reels/', '/reel/'));
        // Only trust the tab if it stayed on the reel: a login wall has other text that isn't the caption.
        if (t?.caption && isReel(t.url) && !LOGIN.test(t.caption)) got = { ...got, caption: t.caption, by: t.by || got?.by, thumb: t.thumb || got?.thumb };
      }
      const res = got?.caption ? await saveReel({ url: r.url, caption: got.caption, by: got.by || r.by, thumb: got.thumb || r.thumb }, c) : null;
      if (res?.st === 'ok') n++; else await markCaptionTry(r.id);
    }
  } finally { busy = false; }
  return n;
}

// Before Gemini is asked to read a phone-shared link, try Instagram's own page (fast, no tab, no login).
setCaptionReader(async r => (await canRead()) ? viaFetch(r.url) : null);