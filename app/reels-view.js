// Reels dashboard view: renders the Reels tab and handles all its interactions.
import { esc, host, clip, normUrl } from '../core/util.js';
import { getCfg } from '../core/kv.js';
import * as BI from './badimg.js';
import * as RR from '../core/reelread.js';
import { saveReel, getReels, deleteReel, dueSoon, isReel, searchReels, pendState, reanalyse, hasRealCaption as hasCap, REEL_CATS, setCategory, restoreCategories, deleteMany, restoreReels } from '../core/reels.js';

const ic = n => `<svg><use href="#i-${n}"/></svg>`;
const EXT = !!(globalThis.chrome?.runtime?.id || globalThis.browser?.runtime?.id) && !!(globalThis.chrome?.tabs || globalThis.browser?.tabs);
const safe = u => /^https?:\/\//i.test(u) ? esc(u) : '#';
const $ = s => document.querySelector(s);

const CATS = {
  all:      { label: 'All reels',       icon: 'grid',    color: '' },
  jobs:     { label: 'Jobs & Hiring',   icon: 'brief',   color: 'job'  },
  websites: { label: 'Websites & Apps', icon: 'grid',    color: 'web'  },
  event:    { label: 'Events',          icon: 'clock',   color: 'ev'   },
  movies:   { label: 'Movies & Shows',  icon: 'film',    color: 'mov'  },
  random:   { label: 'Fun & Random',    icon: 'spark',   color: 'rnd'  },
  due:      { label: 'Due soon',        icon: 'alert',   color: 'due'  },
};

const TYPC = { website: '#3b82f6', app: '#8b5cf6', job: '#f59e0b', movie: '#10b981', event: '#ef4444', company: '#6366f1' };

function entityCard(e) {
  const col = TYPC[e.type] || '#6b7280';
  const href = e.url_hint ? safe(e.url_hint.startsWith('http') ? e.url_hint : 'https://' + e.url_hint) : null;
  return `<div class="ent" style="border-left:3px solid ${col}">
    <div class="enth"><span class="etag">${esc(e.type)}</span><b>${esc(e.name)}</b>${href ? `<a class="elink" href="${href}" target="_blank" rel="noopener noreferrer" aria-label="Open ${esc(e.name)}">${ic('link')}</a>` : ''}</div>
    ${e.note ? `<p class="enote">${esc(e.note)}</p>` : ''}
    ${href ? `<div class="esave"><button class="btn ghost sm" data-entsave="${esc(e.url_hint)}" data-entname="${esc(e.name)}">Save to library</button></div>` : ''}
  </div>`;
}

function reelCard(r) {
  const cat = CATS[r.category] || CATS.random;
  const due = r.reminder_date ? `<span class="chip due">${ic('clock')} ${new Date(r.reminder_date + 'T12:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>` : '';
  const pend = r.pend ? `<span class="chip pend">Analysing…</span>` : '';
  const on = selection.sel.has(r.id);
  return `<article class="rcard${on ? ' selected' : ''}" data-id="${esc(r.id)}">
    ${BI.src(r.thumb) ? `<div class="rpv"><img src="${esc(BI.src(r.thumb))}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"></div>` : ''}
    <div class="rbody">
      <div class="rh">
        <label class="rsel" title="Select"><input type="checkbox" class="selc" data-rsel="${esc(r.id)}"${on ? ' checked' : ''} aria-label="Select ${esc(r.title || 'reel')}"></label>
        <span class="rcat ${cat.color}">${cat.label}</span>${due}${pend}
        <span class="racts">
          <a class="ib sm" href="${safe(r.url)}" target="_blank" rel="noopener noreferrer" title="Open reel">${ic('link')}</a>
          <button class="ib sm del" data-rdel="${esc(r.id)}" title="Delete">${ic('trash')}</button>
        </span>
      </div>
      <h3 class="rtitle">${esc(r.title || 'Reel')}</h3>
      ${r.by ? `<p class="rby">@${esc(r.by)}</p>` : ''}
      ${r.summary ? `<p class="rsumm">${esc(r.summary)}</p>` : ''}
      ${r.points?.length ? `<ul class="rpts">${r.points.map(p => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
      ${r.pend ? (() => { const why = pendState(r); return why
        ? `<div class="rnocap warn" role="status"><p>${esc(why)}</p><div class="rnb"><button class="btn pri sm" data-rre="${esc(r.id)}">Retry now</button>${hasCap(r.caption) ? '' : `<button class="btn ghost sm" data-rcapt="${esc(r.id)}">Paste caption</button>`}</div></div>`
        : `<p class="rwork">${hasCap(r.caption) ? 'Writing the title and description…' : EXT ? 'Reading the caption from Instagram…' : 'Reading the reel…'}</p>`; })() : ''}
      ${r.nocap && !r.pend ? `<div class="rnocap"><p>Instagram only shared the link, so the caption still needs reading. ${EXT
        ? 'Read it from Instagram here, or paste it.'
        : 'Your desktop extension reads it on its next sync (every 5 minutes), or paste it here.'}</p>
        <div class="rnb">${EXT ? `<button class="btn pri sm" data-rread="${esc(r.id)}">Read from Instagram</button>` : ''}<button class="btn ghost sm" data-rcapt="${esc(r.id)}">Paste caption</button></div></div>` : ''}
      ${r.caption ? `<details class="rcap"><summary>Caption</summary><p>${esc(clip(r.caption, 400))}</p></details>` : ''}
      ${r.entities?.length ? `<div class="ents">${r.entities.map(entityCard).join('')}</div>` : ''}
      ${r.tags?.length ? `<div class="tg">${r.tags.map(t => `<span>${esc(t)}</span>`).join('')}</div>` : ''}
    </div>
  </article>`;
}

let curCat = 'all';
let curQ = '';
let reelsMap = {};
let renderTimer;
let lastRows = [];

/** Selection provider for the shared action bar (see app.js). Reels move between the fixed categories. */
export const selection = {
  sel: new Set(),
  noun: n => n === 1 ? 'reel' : 'reels',
  root: () => $('#reelCards'),
  attr: 'rsel',
  visible: () => lastRows.map(r => r.id),
  targets: () => REEL_CATS.map(k => ({ key: k, label: CATS[k].label, group: 'Categories', n: Object.values(reelsMap).filter(r => !r.del && r.category === k).length })),
  current(ids) { const k = new Set(ids.map(id => reelsMap[id]?.category)); return k.size === 1 ? [...k][0] : ''; },
  label: key => CATS[key]?.label || key,
  async move(ids, key) { const u = await setCategory(ids, key); await render(); return u; },
  async undoMove(u) { await restoreCategories(u); await render(); },
  async del(ids) { const s = await deleteMany(ids); await render(); return s; },
  async restore(s) { await restoreReels(s); await render(); },
};

/** Filter reels by a keyword query (from the top search bar). */
export function search(q) { curQ = q || ''; return render(); }

/** Save a reel shared from the phone and refresh the view while the AI analyses it. */
export async function saveShared(url, caption, c) {
  const r = await saveReel({ url, caption }, c);
  if (r.st === 'ok') watchPending();
  return r;
}

// While any reel is still "Analysing…", re-render every 3 s so the AI result appears without a reload.
function watchPending() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(async () => {
    if (!document.querySelector('#reels')?.hidden) await render();
    if (Object.values(await getReels()).some(r => r.pend && !r.del)) watchPending();
  }, 3000);
}

export async function render() {
  reelsMap = await getReels();
  const all = Object.values(reelsMap).filter(r => !r.del);
  const dueList = dueSoon(reelsMap);
  const filter = r => curCat === 'all' ? true : curCat === 'due' ? !!r.reminder_date : r.category === curCat;
  const rows = curQ ? searchReels(all.filter(filter), curQ) : all.filter(filter).sort((a, b) => b.ts - a.ts);
  lastRows = rows;
  for (const id of selection.sel) if (!reelsMap[id] || reelsMap[id].del) selection.sel.delete(id);
  const counts = {};
  for (const k of Object.keys(CATS)) counts[k] = k === 'all' ? all.length : k === 'due' ? dueList.length : all.filter(r => r.category === k).length;
  $('#reelsSide').innerHTML = Object.entries(CATS).map(([k, v]) => `<button class="it${curCat === k ? ' on' : ''}${k === 'due' && dueList.length ? ' warn' : ''}" data-rcat="${k}">${ic(v.icon)}<span>${v.label}</span><i>${counts[k]}</i></button>`).join('');
  const title = curQ ? `Reels matching “${curQ}”` : CATS[curCat]?.label || 'All reels';
  $('#reelsVt').textContent = title;
  $('#reelsVs').textContent = `${rows.length} ${rows.length === 1 ? 'reel' : 'reels'}`;
  $('#reelsDueLink').onclick = () => { document.querySelector('[data-rcat=due]').click(); };
  if (dueList.length) $('#reelsDueTxt').textContent = `${dueList.length} upcoming ${dueList.length === 1 ? 'reminder' : 'reminders'} this week`;
  $('#reelsDue').hidden = !dueList.length;
  $('#reelCards').innerHTML = rows.length ? rows.map(reelCard).join('')
    : curQ ? `<div class="empty"><span class="badge">${ic('search')}</span><h3>No matching reels</h3><p>Try another word: titles, tags, summaries, captions and creators are searched.</p></div>`
      : `<div class="empty"><span class="badge">${ic('film')}</span><h3>No reels yet</h3><p>On Instagram, click the extension toolbar icon or right-click → "Save reel". On the phone, use the Share menu.</p></div>`;
  if (all.some(r => r.pend)) watchPending();
}

export function init(toast) {
  $('#reelsSide').addEventListener('click', e => {
    const b = e.target.closest('[data-rcat]');
    if (!b) return;
    curCat = b.dataset.rcat;
    render();
  });
  $('#reelCards').addEventListener('error', e => {
    if (e.target.tagName === 'IMG' && e.target.closest('.rpv')) e.target.closest('.rpv').remove();
  }, true);
  $('#reelCards').addEventListener('click', async e => {
    const del = e.target.closest('[data-rdel]');
    if (del) { if (!confirm('Delete this reel?')) return; await deleteReel(del.dataset.rdel); await render(); toast('Deleted'); return; }
    const re = e.target.closest('[data-rre]');
    if (re) {
      re.disabled = true;
      toast('Analysing the reel…');
      watchPending();
      const ok = await reanalyse(re.dataset.rre).catch(() => false);
      await render();
      const r = (await getReels())[re.dataset.rre];
      return toast(ok ? 'Reel analysed' : r?.err || (r?.nocap ? 'Couldn\'t read the caption. Use Paste caption.' : 'Done'));
    }
    const rd = e.target.closest('[data-rread]');
    if (rd) {
      // The permission prompt must come straight from the click, before any await.
      const ok = await RR.askRead().catch(() => false); // resolves true at once if already granted
      if (!ok) return toast('Permission for instagram.com is needed to read the caption.');
      rd.disabled = true;
      toast('Reading the caption from Instagram…');
      const n = await RR.readCaptions({ ids: [rd.dataset.rread] }).catch(() => 0);
      await render();
      if (n) watchPending();
      return toast(n ? 'Caption found. Analysing…' : 'Instagram didn\'t show the caption (the reel may be private). Use Paste caption.');
    }
    const cp = e.target.closest('[data-rcapt]');
    if (cp) {
      const r = reelsMap[cp.dataset.rcapt];
      const caption = prompt('Paste the reel\'s caption (in Instagram: tap "more" under the reel, then copy the text):', '');
      if (!r || !caption?.trim()) return;
      const res = await saveReel({ url: r.url, caption: caption.trim() }, await getCfg());
      toast(res.st === 'ok' ? 'Caption added. Analysing…' : 'Caption is too short to describe the reel');
      if (res.st === 'ok') watchPending();
      return render();
    }
    const sv = e.target.closest('[data-entsave]');
    if (sv) {
      const url = normUrl(sv.dataset.entsave.startsWith('http') ? sv.dataset.entsave : 'https://' + sv.dataset.entsave);
      if (!url) return toast('Not a valid address');
      const { saveUrl } = await import('../core/save.js');
      const c = await getCfg();
      toast('Saving to library…');
      const r = await saveUrl(url, c).catch(() => ({ st: 'bad' }));
      toast({ ok: 'Saved to library', dup: 'Already in library', denied: 'Blocked', bad: 'Not a valid address' }[r.st] || 'Done');
    }
  });
  $('#reelsAdd').addEventListener('submit', async e => {
    e.preventDefault();
    const inp = $('#reelsUrl'), url = inp.value.trim();
    inp.value = '';
    if (!isReel(url)) return toast('Paste an instagram.com/reel/… link');
    const c = await getCfg();
    toast('Saving reel…');
    const r = await saveReel({ url, caption: '', thumb: '', by: '', reelId: '' }, c);
    toast({ ok: 'Saved. Analysing…', dup: 'Already saved', bad: 'Not a valid reel link' }[r.st] || 'Done');
    if (r.st === 'ok') await render();
  });
}
