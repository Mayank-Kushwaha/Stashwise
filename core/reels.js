// Instagram Reels save and analysis pipeline. No video download, no session tokens.
// Source of truth: the reel URL and caption text from the page. One Gemini call per reel.
import { clip, normUrl, idOf, esc } from './util.js';
import { getCfg, get as kvGet, set as kvSet } from './kv.js';
import { gen } from './ai.js';
import { markReelsDirty, tx, persist, push } from './store.js';

// ---- Reel ID ----------------------------------------------------------------
// Instagram uses both /reel/ (singular) and /reels/ (plural) in the wild.
const reelIdOf = url => url.match(/\/reels?\/([A-Za-z0-9_-]+)/)?.[1] || null;
export const isReel = url => /instagram\.com\/reels?\//.test(url);

// ---- Schema -----------------------------------------------------------------
const S_STR = { type: 'string' };
const REEL_SCHEMA = {
  type: 'object',
  properties: {
    title:    S_STR,                              // ≤80 chars
    summary:  S_STR,                              // ≤240 chars
    category: { type: 'string', enum: ['jobs', 'websites', 'event', 'movies', 'random'] },
    entities: {
      type: 'array', items: {
        type: 'object',
        properties: { name: S_STR, type: S_STR, url_hint: S_STR, note: S_STR },
        required: ['name', 'type'],
      },
    },
    reminder_date: S_STR,  // ISO 8601 date YYYY-MM-DD or '' if none
    tags:     { type: 'array', items: S_STR },
  },
  required: ['title', 'summary', 'category', 'entities', 'tags'],
};

const PROMPT = (caption, url) =>
  `You are analysing an Instagram reel saved by the user. The reel page URL is ${url}.` +
  (caption ? `\n\nCaption text from the reel:\n${caption.slice(0, 2000)}` : '\n\nNo caption is available for this reel.') +
  `\n\nReturn JSON with:
title: short label for this reel (≤80 chars)
summary: 1-2 sentence factual summary of what the reel is about (≤240 chars)
category: one of jobs | websites | event | movies | random
  - jobs: hiring, job openings, internships, test opportunities, vacancies
  - websites: mentions useful/hidden/interesting websites or apps
  - event: an event with a date or deadline
  - movies: about a film, series or show
  - random: funny, entertainment or anything else
entities: array of things mentioned (websites, apps, job platforms, movie titles, event names, companies)
  each: name (the product/website/movie name), type (website|app|job|movie|event|company), url_hint (guessed URL if any), note (1 sentence what it is)
reminder_date: ISO date YYYY-MM-DD if the reel mentions a specific date/deadline, otherwise ""
tags: 3-6 lowercase keywords
Return ONLY the JSON object.`;

// ---- Storage ----------------------------------------------------------------
// Reels are stored in a separate key space to keep them out of the bookmark library.
// kv: 'reels' = { [id]: ReelRecord }
// ReelRecord fields: id, url, reelId, caption, thumb, by, ts, u, pend, ...analysis fields

export async function listReels() { return Object.values(await kvGet('reels') || {}); }
export async function getReels()  { return await kvGet('reels') || {}; }
async function saveReels(map)     { await kvSet({ reels: map }); }

export async function deleteReel(id) {
  const map = await getReels();
  if (!map[id]) return;
  map[id] = { id, del: 1, u: Date.now() }; // tombstone so deletion syncs
  await saveReels(map);
  await tx(async () => { await markReelsDirty(); await persist(); });
  push().catch(() => {});
}

// ---- Extractor (injected into the tab) ----------------------------------------
export function extractReel() {
  const meta  = n => document.querySelector(`meta[property="${n}"],meta[name="${n}"]`)?.content || '';
  const caption = (() => {
    const sel = [
      '[data-testid=post-comment-root] span',
      'article h1',
      'article span._aade',
      'span._aade',
      'div._a9zs h1',
    ];
    for (const s of sel) { const e = document.querySelector(s); if (e?.innerText?.trim()) return e.innerText.trim(); }
    return '';
  })();
  const thumb = meta('og:image') || '';
  const by    = document.querySelector('a.x1i10hfl[href^="/"]')?.innerText?.trim() || meta('og:title').split(' ')?.[0] || '';
  // Both /reel/ and /reels/ appear in the wild; normalise to /reels/ for consistency.
  const url   = location.href.replace(/\/reel\//, '/reels/');
  const reelId = url.match(/\/reels?\/([A-Za-z0-9_-]+)/)?.[1] || '';
  return { url, caption, thumb, by, reelId };
}

// ---- Save ----------------------------------------------------------------
export async function saveReel(raw, c) {
  const url  = normUrl((raw.url || raw).replace(/\/reel\//, '/reels/'));
  if (!url) return { st: 'bad' };
  const id   = await idOf(url);
  const map  = await getReels();
  if (map[id]) return { st: 'dup', id };
  const now  = Date.now();
  const rec  = { id, url, reelId: raw.reelId || reelIdOf(url) || '', caption: clip(raw.caption || '', 2000), thumb: raw.thumb || '', by: raw.by || '', ts: now, u: now, pend: 1, category: 'random', title: 'Reel', summary: '', entities: [], tags: [], reminder_date: '' };
  map[id] = rec;
  await saveReels(map);
  await tx(async () => { await markReelsDirty(); await persist(); });
  push().catch(() => {});
  return { st: 'ok', id };
}

// ---- Enrich ----------------------------------------------------------------
export async function enrichReel(id, c) {
  if (!c.gem) return false;
  const map = await getReels();
  const r   = map[id];
  if (!r || !r.pend) return false;
  let a;
  try {
    a = await gen(c, PROMPT(r.caption, r.url), REEL_SCHEMA);
  } catch (e) {
    if (![429, 401, 403].includes(e.status)) {
      r.pend = 0;
      map[id] = r;
      await saveReels(map);
    }
    throw e;
  }
  r.pend = 0;
  r.title      = clip(a.title   || r.title,   80);
  r.summary    = clip(a.summary || '',         240);
  r.category   = ['jobs', 'websites', 'event', 'movies', 'random'].includes(a.category) ? a.category : 'random';
  r.entities   = (Array.isArray(a.entities) ? a.entities : []).slice(0, 15).map(e => ({ name: clip(e.name, 60), type: e.type || 'website', url_hint: clip(e.url_hint || '', 200), note: clip(e.note || '', 180) }));
  r.tags       = (Array.isArray(a.tags) ? a.tags : []).slice(0, 6).map(t => clip(t, 24).toLowerCase()).filter(Boolean);
  r.reminder_date = a.reminder_date?.match(/^\d{4}-\d{2}-\d{2}$/) ? a.reminder_date : '';
  r.u = Date.now();
  map[id] = r;
  await saveReels(map);
  await tx(async () => { await markReelsDirty(); await persist(); });
  push().catch(() => {});
  return true;
}

export async function retryReels() {
  const c = await getCfg();
  if (!c.gem) return 0;
  const map = await getReels(); let n = 0;
  for (const id in map) if (map[id].pend) try { if (await enrichReel(id, c)) n++; } catch (e) { if ([429, 401, 403].includes(e.status)) break; }
  return n;
}

// ---- Due-soon filter -------------------------------------------------------
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d, n) => new Date(new Date(d).getTime() + n * 864e5).toISOString().slice(0, 10);
export const dueSoon = (map, days = 7) => Object.values(map).filter(r => r.reminder_date && r.reminder_date >= today() && r.reminder_date <= addDays(today(), days));
