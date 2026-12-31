// Instagram Reels save and analysis pipeline. No video download, no session tokens.
// Source of truth: the reel URL and caption text from the page. One Gemini call per reel.
import { clip, idOf } from './util.js';
import { getCfg, get as kvGet, set as kvSet } from './kv.js';
import { gen, genUrl } from './ai.js';
import { setReelsDirty, push } from './store.js';

// ---- Reel links -------------------------------------------------------------
// Links seen in the wild, on www., m., or no subdomain (and instagr.am):
//   /reel/ID  /reels/ID  /p/ID  /tv/ID   (posts and reels)
//   /share/reel/CODE  /share/p/CODE  /share/CODE   (newer "Share to…" links from the mobile app)
// Query strings (?igsh=…, ?utm_source=…) are tracking noise and are dropped.
const IG = /^https?:\/\/(?:(?:www|m)\.)?(?:instagram\.com|instagr\.am)\/(share\/(?:reels?\/|p\/)?|reels?\/|p\/|tv\/)([A-Za-z0-9_-]{5,})/i;
export const isReel = url => IG.test(String(url || '').trim());

/** Canonical reel URL used for storage and dedupe. '' if not an Instagram post/reel link. */
export function reelUrl(u) {
  const m = String(u || '').trim().match(IG);
  if (!m) return '';
  const kind = m[1].toLowerCase();
  if (kind.startsWith('share')) return `https://instagram.com/share/${kind.includes('p/') ? 'p/' : kind.includes('reel') ? 'reel/' : ''}${m[2]}`;
  // /reel/ and /reels/ are the same page; /reels/ matches the IDs of reels saved by earlier versions.
  return `https://instagram.com/${kind === 'p/' ? 'p' : kind === 'tv/' ? 'tv' : 'reels'}/${m[2]}`;
}
const reelIdOf = url => String(url || '').match(IG)?.[2] || '';
const isShareLink = url => /instagram\.com\/share\//i.test(url);
/** Public embed page with the caption; easier for Gemini to read than the login-walled reel page. */
const embedUrl = url => isShareLink(url) ? '' : url.replace(/\/reels\//, '/reel/') + '/embed/captioned/';

// ---- Schema and prompts -----------------------------------------------------
const CATS = ['jobs', 'websites', 'event', 'movies', 'random'];
const S_STR = { type: 'string' };
const REEL_SCHEMA = {
  type: 'object',
  properties: {
    title: S_STR, summary: S_STR,
    points: { type: 'array', items: S_STR },
    category: { type: 'string', enum: CATS },
    entities: { type: 'array', items: { type: 'object', properties: { name: S_STR, type: S_STR, url_hint: S_STR, note: S_STR }, required: ['name', 'type'] } },
    reminder_date: S_STR,
    tags: { type: 'array', items: S_STR },
  },
  required: ['title', 'summary', 'points', 'category', 'entities', 'tags'],
};

const FIELDS =
  `Return JSON with:\n` +
  `- title: specific title, max 80 chars, naming the real subject (e.g. "Free AI tool that removes video backgrounds", never "Cool reel").\n` +
  `- summary: 2-4 sentences, max 500 chars: what the reel shows or teaches and why it is useful. Be concrete: names, numbers, steps, prices, places, dates.\n` +
  `- points: up to 5 key takeaways, each max 120 chars ([] if none).\n` +
  `- category: jobs (hiring, openings, internships, career advice) | websites (websites, apps, tools, AI tools, software, online resources) | event (something happening at a date or place) | movies (movies, shows, series, trailers) | random (anything else).\n` +
  `- entities: websites, apps, tools, companies, jobs, movies or events mentioned, as {name, type (website|app|job|movie|event|company), url_hint (domain or URL if known, else ""), note (what it is, max 180 chars)}.\n` +
  `- reminder_date: YYYY-MM-DD if a specific upcoming date (deadline, release, event) is mentioned, else "".\n` +
  `- tags: 5-10 lowercase search keywords: the main subject, the format (tutorial, review, recipe, news, tips…), named tools/people/places, and words someone would type to find this reel later. No "#", and no generic tags like reel, instagram, viral, fyp, trending.\n` +
  `Use only facts from the reel. Do not invent details.`;

const PROMPT_WITH_CAPTION = (r, caption) =>
  `You are filing an Instagram reel into a personal library so it is easy to find later by search.\n` +
  `Reel URL: ${r.url}${r.by ? `\nCreator: @${r.by}` : ''}\n\nCaption and hashtags:\n${caption.slice(0, 2000)}\n\n${FIELDS}\nJSON only.`;

const PROMPT_URL_ONLY = r => {
  const emb = embedUrl(r.url);
  return `You are filing an Instagram reel into a personal library so it is easy to find later by search.\n` +
    `Read the reel's caption and content from ${emb ? `${emb} (public embed page with the caption) or ` : ''}${r.url}. ` +
    `You may also search the web for this exact reel.\n` +
    `If you cannot find this reel's actual caption or content, reply with exactly {"found": false} and nothing else. Never guess from the URL alone.\n` +
    `Otherwise reply with "found": true plus these fields.\n${FIELDS}\nReply with the JSON object only.`;
};

// A caption that is only hashtags or very short has little content, but its hashtags still help.
export const hasRealCaption = c => !!c && c.replace(/#\S+/g, '').replace(/\s+/g, '').length > 15;

// Gemini sometimes "analyses" its own failure ("Unable to fetch content … due to access limitations").
// Such a reply describes the error, not the reel, so it is treated as "couldn't read it".
// The pattern needs a failure verb aimed at the page itself, so a real summary such as
// "deals you cannot find elsewhere" or "an app that bypasses access restrictions" is not caught.
const FAIL = new RegExp([
  String.raw`\b(unable to|could ?n['o]?t|can ?not|cannot|failed to|not able to|no access to)\b[^.]{0,40}?\b(fetch|access|retriev|read|load|analy[sz]|view|open)\w*\b[^.]{0,30}?\b(content|page|url|link|reel|video|post|instagram|caption)`,
  String.raw`\bdue to (access|privacy|login) (limitation|restriction|requirement)s?`,
  String.raw`\b(the )?(content|caption|page|reel|post) (is )?(not available|unavailable|inaccessible|not accessible)\b`,
].join('|'), 'i');
export const looksFailed = a => !a || FAIL.test(`${a.title || ''} ${a.summary || ''}`) ||
  /^\s*(instagram\s+)?reels?(\s+(analysis|summary|content))?\s*$/i.test(a.title || '') ||
  (Array.isArray(a.tags) && a.tags.includes('unavailable'));
const hasHashtags = c => /#[\p{L}\p{N}_]{2,}/u.test(c || '');

const JUNK_TAGS = new Set(['reel', 'reels', 'instagram', 'insta', 'ig', 'viral', 'fyp', 'foryou', 'foryoupage', 'trending', 'explore', 'explorepage']);
const cleanTags = t => [...new Set((Array.isArray(t) ? t : [])
  .map(x => clip(String(x).replace(/^#+/, ''), 30).toLowerCase()).filter(x => x && !JUNK_TAGS.has(x)))].slice(0, 10);

// ---- Storage ----------------------------------------------------------------
export async function listReels() { return Object.values(await kvGet('reels') || {}); }
export async function getReels()  { return await kvGet('reels') || {}; }
async function saveReels(map)     { await kvSet({ reels: map }); }

// After any reel write, mark dirty then push so the Gist gets rl-<device>.json.
async function flushReels(c) {
  if (!c?.gh) return;
  await setReelsDirty();
  push().catch(() => {});
}

// ---- Extractor (injected into the tab, must be self-contained) ----------------
export function extractReel() {
  const meta = n => document.querySelector(`meta[property="${n}"],meta[name="${n}"]`)?.content || '';
  // Instagram's own link-preview tags: og:description = '12 likes, 3 comments - user on Dec 1, 2026: "caption"',
  // og:title = 'user on Instagram: "caption"'. These are the most reliable source of the caption.
  const fromMeta = () => {
    for (const s of [meta('og:description'), meta('og:title'), meta('description')]) {
      const m = s.match(/:\s*["“]([\s\S]{8,}?)["”]\s*\.?\s*$/);
      if (m) return { caption: m[1].trim(), by: s.match(/(?:^|- )([A-Za-z0-9._]{2,30}) on /)?.[1] || '' };
    }
    return null;
  };

  // Instagram renders captions via React after page load. We poll for up to 4 s.
  function getCaption() {
    const m = fromMeta();
    if (m) return m.caption;
    for (const s of ['[data-testid=post-comment-root] span', 'article h1', 'article span._aade', 'span._aade', 'div._a9zs h1', 'h1', '[class*="x193iq5w"]']) {
      const e = document.querySelector(s);
      if (e?.innerText?.trim().length > 10) return e.innerText.trim();
    }
    // Fall back: scan all spans with meaningful text under the reel
    const spans = [...document.querySelectorAll('span')].filter(el => {
      const t = el.innerText?.trim();
      return t && t.length > 15 && t.length < 500 && !el.closest('nav') && !el.closest('header');
    });
    return spans[0]?.innerText?.trim() || '';
  }

  return new Promise(resolve => {
    const start = Date.now();
    function attempt() {
      const caption = getCaption();
      if (caption || Date.now() - start > 4000) {
        const url    = location.href.replace(/\/reel\//, '/reels/');
        const reelId = url.match(/\/reels?\/([A-Za-z0-9_-]+)/)?.[1] || '';
        const by = fromMeta()?.by || document.querySelector('a.x1i10hfl[href^="/"]')?.innerText?.trim() || '';
        resolve({ url, caption, thumb: meta('og:image') || '', by, reelId });
      } else setTimeout(attempt, 400);
    }
    attempt();
  });
}

// ---- Save ----------------------------------------------------------------
/** raw = URL string or {url, caption, thumb, by, reelId}. Returns {st: ok|dup|bad, id}. */
export async function saveReel(raw, c) {
  const r0  = typeof raw === 'string' ? { url: raw } : raw || {};
  const url = reelUrl(r0.url);
  if (!url) return { st: 'bad' };
  const id  = await idOf(url);
  const reelId = r0.reelId || reelIdOf(url);
  const map = await getReels();
  const prev = map[id] && !map[id].del ? map[id]
    : Object.values(map).find(r => !r.del && reelId && r.reelId === reelId);
  const caption = clip(r0.caption || '', 2000);
  if (prev) {
    // Saved before without a caption (typical for a phone share). If this save brings the caption
    // (e.g. the extension on the open reel page), fill it in and analyse again.
    if (!hasRealCaption(prev.caption) && hasRealCaption(caption)) {
      Object.assign(prev, { caption, thumb: r0.thumb || prev.thumb, by: r0.by || prev.by, pend: 1, nocap: 0, capTry: 0, ana: 0, tries: 0, err: undefined, u: Date.now() });
      await saveReels(map);
      enrichReel(prev.id, c).catch(() => {});
      flushReels(c);
      return { st: 'ok', id: prev.id };
    }
    return { st: 'dup', id: prev.id };
  }
  const now = Date.now();
  map[id] = { id, url, reelId, caption, thumb: r0.thumb || '', by: r0.by || '', ts: now, u: now, pend: 1, category: 'random', title: 'Instagram reel', summary: '', points: [], entities: [], tags: [], reminder_date: '' };
  await saveReels(map);
  enrichReel(id, c).catch(() => {});
  flushReels(c);
  return { st: 'ok', id };
}

export async function deleteReel(id) {
  const c = await getCfg();
  const map = await getReels();
  if (!map[id]) return;
  map[id] = { id, del: 1, u: Date.now() };
  await saveReels(map);
  flushReels(c);
}

// ---- Bulk actions -----------------------------------------------------------
export const REEL_CATS = CATS;

/** Move reels to an existing category. Returns the undo list for restoreCategories(). */
export async function setCategory(ids, cat) {
  if (!CATS.includes(cat)) return [];
  const c = await getCfg(), map = await getReels(), now = Date.now(), undo = [];
  for (const id of ids) {
    const r = map[id];
    if (!r || r.del || r.category === cat) continue;
    undo.push({ id, category: r.category, lk: r.lk || 0 });
    Object.assign(r, { category: cat, u: now, ...(r.pend ? { lk: 1 } : {}) });
  }
  await saveReels(map);
  flushReels(c);
  return undo;
}
export async function restoreCategories(undo) {
  const c = await getCfg(), map = await getReels(), now = Date.now();
  for (const x of undo) if (map[x.id] && !map[x.id].del) Object.assign(map[x.id], { category: x.category, lk: x.lk, u: now });
  await saveReels(map);
  flushReels(c);
}

/** Delete several reels in one write. Returns a snapshot for restoreReels() (undo). */
export async function deleteMany(ids) {
  const c = await getCfg(), map = await getReels(), now = Date.now(), snap = [];
  for (const id of ids) {
    if (!map[id] || map[id].del) continue;
    snap.push(map[id]);
    map[id] = { id, del: 1, u: now };
  }
  await saveReels(map);
  flushReels(c);
  return snap;
}
export async function restoreReels(snap) {
  const c = await getCfg(), map = await getReels(), now = Date.now();
  for (const r of snap) map[r.id] = { ...r, u: now };
  await saveReels(map);
  flushReels(c);
}

// ---- Enrich ----------------------------------------------------------------
/** Ask Gemini to read the reel itself (phone shares usually carry only the link). null = not found. */
async function analyseByUrl(c, r) {
  // Search grounding helps find the caption when Instagram blocks the fetch. If the model or key
  // doesn't allow combining tools, retry with URL reading only.
  for (const tools of [[{ type: 'url_context' }, { type: 'google_search' }], [{ type: 'url_context' }]]) {
    try {
      const a = await genUrl(c, PROMPT_URL_ONLY(r), tools);
      return a && a.found !== false && a.title && a.summary && !looksFailed(a) ? a : null;
    } catch (e) {
      if ([429, 401, 403].includes(e.status)) throw e;
    }
  }
  return null;
}

// The extension registers a fast caption reader (Instagram's own page, see reelread.js) that runs before
// Gemini is asked to read the link. Gemini can't open Instagram, so without it a phone share has no text.
let captionReader = null;
export const setCaptionReader = f => { captionReader = f; };

const LOCK = 90e3;     // another tab or the background is analysing this reel right now
const MAX_TRIES = 4;   // then stop retrying by itself and show the error with a Retry button
const ERRS = {
  401: 'Gemini rejected the key. Check it in Settings.',
  403: 'This Gemini key is not allowed to use the API. Check it in Settings.',
  429: 'Gemini\'s free limit is used up for now. It retries by itself.',
  408: 'Gemini took too long to answer.',
  0: 'No connection to Gemini.',
};
const errText = e => ERRS[e?.status] ?? `Analysis failed${e?.status ? ` (Gemini ${e.status})` : ''}.`;

/** Write fields to one reel without clobbering changes made to other reels meanwhile. */
async function patch(id, f) {
  const map = await getReels();
  if (!map[id] || map[id].del) return null;
  f(map[id]);
  await saveReels(map);
  return map[id];
}

const inflight = new Map(); // id -> running analysis in this page or worker
/** Analyse one pending reel. force = ignore the lock and the retry limit (the user pressed Retry).
 *  A second call for the same reel while one runs here gets the same result instead of a second Gemini call. */
export function enrichReel(id, c, force = false) {
  if (inflight.has(id)) return inflight.get(id);
  const p = analyse(id, c, force).finally(() => inflight.delete(id));
  inflight.set(id, p);
  return p;
}

async function analyse(id, c, force) {
  if (!c.gem) { await patch(id, r => { if (r.pend) r.err = 'Add your Gemini key in Settings to analyse reels.'; }); return false; }
  let go = false;
  const r = await patch(id, x => {
    if (!x.pend || (!force && (Date.now() - (x.ana || 0) < LOCK || (x.tries || 0) >= MAX_TRIES))) return;
    x.ana = Date.now();
    x.tries = (x.tries || 0) + 1;
    go = true;
  });
  if (!go) return false;
  let a = null, cap = r.caption, extra = {};
  try {
    if (!hasRealCaption(cap) && captionReader) {
      const got = await captionReader(r).catch(() => null);
      if (got?.caption && hasRealCaption(got.caption)) {
        cap = clip(got.caption, 2000);
        extra = { caption: cap, by: got.by || r.by, thumb: got.thumb || r.thumb, nocap: 0 };
      }
    }
    if (hasRealCaption(cap)) a = await gen(c, PROMPT_WITH_CAPTION({ ...r, ...extra }, cap), REEL_SCHEMA);
    else {
      a = await analyseByUrl(c, r);
      // Hashtags alone still say what the reel is about.
      if (!a && hasHashtags(cap)) { a = await gen(c, PROMPT_WITH_CAPTION(r, cap), REEL_SCHEMA); if (looksFailed(a)) a = null; }
    }
    if (a && looksFailed(a)) a = null;
  } catch (e) {
    const out = await patch(id, x => {
      Object.assign(x, extra);
      x.ana = 0; x.err = errText(e);
      // Rate limits and key problems keep the reel queued; anything else stops after MAX_TRIES.
      if (![429, 401, 403].includes(e.status) && (x.tries || 0) >= MAX_TRIES) { x.pend = 0; if (!hasRealCaption(x.caption)) blank(x); }
    });
    if (out) flushReels(c);
    throw e;
  }
  const cur = await patch(id, x => {
    Object.assign(x, extra);
    delete x.err; x.ana = 0; x.tries = 0;
    x.pend = 0;
    x.u = Date.now();
    if (!a) {
      // Nothing readable: keep the reel (it's still in the Reels tab) and say how to fill it in. No guessing.
      blank(x);
      return;
    }
    x.nocap = 0;
    x.title         = clip(a.title || x.title, 80);
    x.summary       = clip(a.summary || '', 500);
    x.points        = (Array.isArray(a.points) ? a.points : []).map(p => clip(p, 120)).filter(Boolean).slice(0, 5);
    // lk = the user chose a category while the reel was waiting for AI: keep it.
    if (!x.lk) x.category = CATS.includes(a.category) ? a.category : 'random';
    delete x.lk;
    x.entities      = (Array.isArray(a.entities) ? a.entities : []).filter(e => e?.name).slice(0, 15).map(e => ({ name: clip(e.name, 60), type: clip(e.type || 'website', 20).toLowerCase(), url_hint: clip(e.url_hint || '', 200), note: clip(e.note || '', 180) }));
    x.tags          = cleanTags(a.tags);
    x.reminder_date = a.reminder_date?.match(/^\d{4}-\d{2}-\d{2}$/) ? a.reminder_date : '';
  });
  if (cur) flushReels(c);
  return !!(cur && a);
}
function blank(r) {
  Object.assign(r, { nocap: 1, title: r.by ? `Reel by @${r.by}` : 'Instagram reel', summary: '', points: [], entities: [], tags: [], reminder_date: '' });
  if (!r.lk) r.category = 'random';
}

/** Reels analysed by older versions from an error message ("Unable to fetch…"): clear the fake
 *  description and mark them as needing a caption. Returns how many were fixed. */
export async function repairReels() {
  const map = await getReels(), now = Date.now();
  let n = 0;
  for (const r of Object.values(map)) {
    if (r.del || r.pend || r.nocap || hasRealCaption(r.caption) || !looksFailed(r)) continue;
    blank(r);
    r.u = now;
    n++;
  }
  if (n) { await saveReels(map); flushReels(await getCfg()); }
  return n;
}

/** Reels still waiting for their caption, which the desktop extension can read from Instagram.
 *  Each is tried at most 3 times, 30 minutes apart (manual "Read from Instagram" ignores this). */
export const needsCaption = (r, now = Date.now()) =>
  !r.del && !r.pend && r.nocap && !hasRealCaption(r.caption) && (r.capTry || 0) < 3 && now - (r.capAt || 0) > 30 * 60e3;

/** Record a failed caption read (local bookkeeping only; does not change u, so it doesn't sync). */
export async function markCaptionTry(id) {
  const map = await getReels();
  if (!map[id]) return;
  map[id].capTry = (map[id].capTry || 0) + 1;
  map[id].capAt = Date.now();
  await saveReels(map);
}

let retrying = null;
/** Analyse every pending reel (one at a time; a second call while running joins the first). */
export function retryReels() {
  return retrying ??= (async () => {
    const c = await getCfg();
    if (!c.gem) return 0;
    await repairReels();
    let n = 0;
    for (const id of Object.keys(await getReels())) {
      try { if (await enrichReel(id, c)) n++; } catch (e) { if ([429, 401, 403].includes(e.status)) break; }
    }
    return n;
  })().finally(() => { retrying = null; });
}

/** Re-run AI analysis on one reel now (the Retry button). */
export async function reanalyse(id) {
  const c = await getCfg();
  const r = await patch(id, x => { x.pend = 1; x.ana = 0; delete x.err; });
  if (!r) return false;
  return enrichReel(id, c, true);
}

/** Card state for a pending reel: '' (working on it), or a message to show with a Retry button. */
export function pendState(r, now = Date.now()) {
  if (!r.pend) return '';
  if (r.err) return r.err;
  if (now - (r.ana || r.ts || now) > 3 * 60e3) return 'This is taking longer than expected.';
  return '';
}
// ---- Search (local, no AI) -------------------------------------------------
/** Keyword search over reels: every word must match somewhere; title and tags rank higher. */
export function searchReels(list, q) {
  const words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return list;
  const fields = r => [
    [r.title, 3], [(r.tags || []).join(' '), 2], [r.summary, 1.5], [(r.points || []).join(' '), 1],
    [(r.entities || []).map(e => `${e.name} ${e.note}`).join(' '), 1.5], [r.by, 1], [r.caption, 0.5], [r.category, 0.5],
  ].map(([t, w]) => [String(t || '').toLowerCase(), w]);
  return list.map(r => {
    const f = fields(r);
    let s = 0;
    for (const w of words) {
      const hit = f.reduce((a, [t, wt]) => a + (t.includes(w) ? wt : 0), 0);
      if (!hit) return null;
      s += hit;
    }
    return [r, s];
  }).filter(Boolean).sort((a, b) => b[1] - a[1] || b[0].ts - a[0].ts).map(x => x[0]);
}

// ---- Due-soon filter -------------------------------------------------------
const today   = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => new Date(new Date(d).getTime() + n * 864e5).toISOString().slice(0, 10);
export const dueSoon = (map, days = 7) => Object.values(map).filter(r => !r.del && r.reminder_date && r.reminder_date >= today() && r.reminder_date <= addDays(today(), days));
