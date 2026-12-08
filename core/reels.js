// Instagram Reels save and analysis pipeline. No video download, no session tokens.
// Source of truth: the reel URL and caption text from the page. One Gemini call per reel.
import { clip, normUrl, idOf } from './util.js';
import { getCfg, get as kvGet, set as kvSet } from './kv.js';
import { gen, genUrl } from './ai.js';
import { setReelsDirty, push } from './store.js';

// ---- Reel ID ----------------------------------------------------------------
const reelIdOf = url => url.match(/\/reels?\/([A-Za-z0-9_-]+)/)?.[1] || null;
export const isReel = url => /instagram\.com\/reels?\//.test(url);

// ---- Schema -----------------------------------------------------------------
const S_STR = { type: 'string' };
const REEL_SCHEMA = {
  type: 'object',
  properties: {
    title:    S_STR, summary: S_STR,
    category: { type: 'string', enum: ['jobs', 'websites', 'event', 'movies', 'random'] },
    entities: { type: 'array', items: { type: 'object', properties: { name: S_STR, type: S_STR, url_hint: S_STR, note: S_STR }, required: ['name', 'type'] } },
    reminder_date: S_STR,
    tags: { type: 'array', items: S_STR },
  },
  required: ['title', 'summary', 'category', 'entities', 'tags'],
};

const PROMPT_WITH_CAPTION = (caption, url) =>
  `You are analysing an Instagram reel. URL: ${url}.\n\nCaption and hashtags:\n${caption.slice(0, 2000)}\n\n` +
  `Return JSON: title (<=80 chars), summary (1-2 sentences, <=240 chars), category (jobs|websites|event|movies|random), entities (array of {name,type,url_hint,note} for websites/apps/jobs/movies/events mentioned), reminder_date (YYYY-MM-DD if a specific date mentioned, else ""), tags (3-6 lowercase). JSON only.`;

const PROMPT_URL_ONLY = url =>
  `Fetch this Instagram reel page and analyse its caption and content: ${url}\n\n` +
  `Return JSON: title (<=80 chars), summary (1-2 sentences, <=240 chars), category (jobs|websites|event|movies|random), entities (array of {name,type,url_hint,note} for websites/apps/jobs/movies/events mentioned), reminder_date (YYYY-MM-DD if a specific date mentioned, else ""), tags (3-6 lowercase). JSON only.`;

// A caption that is only hashtags or very short has no real content.
const hasRealCaption = c => c && c.replace(/#\S+/g, '').replace(/\s+/g, '').length > 15;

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

  // Instagram renders captions via React after page load. We poll for up to 4 s.
  function getCaption() {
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
        resolve({ url, caption, thumb: meta('og:image') || '', by: document.querySelector('a.x1i10hfl[href^="/"]')?.innerText?.trim() || '', reelId });
      } else setTimeout(attempt, 400);
    }
    attempt();
  });
}

// ---- Save ----------------------------------------------------------------
export async function saveReel(raw, c) {
  const url = normUrl((raw.url || raw).replace(/\/reel\//, '/reels/'));
  if (!url) return { st: 'bad' };
  const id  = await idOf(url);
  const map = await getReels();
  if (map[id] && !map[id].del) return { st: 'dup', id };
  const now = Date.now();
  map[id] = { id, url, reelId: raw.reelId || reelIdOf(url) || '', caption: clip(raw.caption || '', 2000), thumb: raw.thumb || '', by: raw.by || '', ts: now, u: now, pend: 1, category: 'random', title: 'Reel', summary: '', entities: [], tags: [], reminder_date: '' };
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

// ---- Enrich ----------------------------------------------------------------
export async function enrichReel(id, c) {
  if (!c.gem) return false;
  const map = await getReels();
  const r   = map[id];
  if (!r || !r.pend) return false;
  let a;
  try {
    // If we have real caption text (desktop or Android share with text), use direct structured generation.
    // If caption is missing or hashtag-only (most mobile shares), use URL context — Gemini tries to fetch
    // the page. Instagram blocks its crawler, so this usually returns empty too. That's the platform limit.
    // We still try because some reels are reachable by Gemini's index cache.
    if (hasRealCaption(r.caption)) {
      a = await gen(c, PROMPT_WITH_CAPTION(r.caption, r.url), REEL_SCHEMA);
    } else {
      try {
        a = await genUrl(c, PROMPT_URL_ONLY(r.url));
        if (!a.title) throw new Error('empty');
      } catch {
        // Gemini couldn't fetch the page either; fall back to caption-only analysis (which may be hashtags only).
        const fallbackCaption = r.caption || '(no caption)';
        a = await gen(c, PROMPT_WITH_CAPTION(fallbackCaption, r.url), REEL_SCHEMA);
      }
    }
  } catch (e) {
    if (![429, 401, 403].includes(e.status)) { r.pend = 0; map[id] = r; await saveReels(map); }
    throw e;
  }
  r.pend          = 0;
  r.title         = clip(a.title   || r.title, 80);
  r.summary       = clip(a.summary || '',       240);
  r.category      = ['jobs', 'websites', 'event', 'movies', 'random'].includes(a.category) ? a.category : 'random';
  r.entities      = (Array.isArray(a.entities) ? a.entities : []).slice(0, 15).map(e => ({ name: clip(e.name, 60), type: e.type || 'website', url_hint: clip(e.url_hint || '', 200), note: clip(e.note || '', 180) }));
  r.tags          = (Array.isArray(a.tags) ? a.tags : []).slice(0, 6).map(t => clip(t, 24).toLowerCase()).filter(Boolean);
  r.reminder_date = a.reminder_date?.match(/^\d{4}-\d{2}-\d{2}$/) ? a.reminder_date : '';
  r.u = Date.now();
  map[id] = r;
  await saveReels(map);
  flushReels(c);
  return true;
}

export async function retryReels() {
  const c = await getCfg();
  if (!c.gem) return 0;
  const map = await getReels();
  let n = 0;
  for (const id in map) {
    if (map[id].pend) try { if (await enrichReel(id, c)) n++; } catch (e) { if ([429, 401, 403].includes(e.status)) break; }
  }
  return n;
}

// ---- Due-soon filter -------------------------------------------------------
const today   = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => new Date(new Date(d).getTime() + n * 864e5).toISOString().slice(0, 10);
export const dueSoon = (map, days = 7) => Object.values(map).filter(r => r.reminder_date && r.reminder_date >= today() && r.reminder_date <= addDays(today(), days));
