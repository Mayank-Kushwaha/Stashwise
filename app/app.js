// Dashboard. Runs as the extension's full-tab page and as the mobile PWA (same code).
import { X, esc, host, tc, clip, normUrl } from '../core/util.js';
import { isReel, repairReels, retryReels } from '../core/reels.js';
import { readCaptions } from '../core/reelread.js';
import { get, set, getCfg, saveCfg } from '../core/kv.js';
import { S, tx, live, vis, hidden, put, persist, push, sync } from '../core/store.js';
import { index } from '../core/topics.js';
import { kw, rrf } from '../core/search.js';
import { saveUrl, edit, pin, hide, remove, retry, ask, semantic, preview, applyMoves, moveReels, moveTo, removeMany, restore } from '../core/save.js';
import * as G from '../core/gist.js';
import { embed, gen } from '../core/ai.js';
import * as IM from '../core/images.js';
import * as W from '../core/watch.js';
import * as RV from './reels-view.js';
import * as BI from './badimg.js';
import * as V from './version.js';

const $ = s => document.querySelector(s);
// f = special sidebar filter: '' | pend (waiting for AI) | watch (watched) | iss (address issues)
// ptop = pinned topics (keys from pkey), kept on this device.
const st = { sec: '', top: '', q: '', fused: null, f: '', lim: 120, view: 'lib', synced: '', ptop: new Set() };
const pkey = (s, p) => s + '\u001f' + p;
const FILT = { pend: b => b.pend, watch: b => b.w, iss: b => b.w && (b.wv || b.wd) };
const FLBL = { pend: 'Waiting for AI', watch: 'Watched addresses', iss: 'Address issues', hid: 'Hidden cards' };
let timer;

/** Toast message. act = {label, fn} adds a button (e.g. Undo) and keeps the toast up longer. */
const toast = (m, act) => {
  const t = $('#toast'), a = $('#toastA');
  $('#toastT').textContent = m;
  a.hidden = !act;
  t.classList.toggle('act', !!act);
  if (act) { a.textContent = act.label; a.onclick = () => { t.classList.remove('on', 'act'); act.fn(); }; }
  t.classList.add('on');
  clearTimeout(timer);
  timer = setTimeout(() => t.classList.remove('on', 'act'), act ? 7000 : 3200);
};
const safe = u => /^https?:\/\//i.test(u) ? esc(u) : '#';
const busy = async (label, f) => { toast(label + '…'); try { const r = await f(); return r; } catch (e) { toast(`${label} failed: ${e.message}`); } };

/* ---------- render ---------- */
function items() {
  // Hidden cards appear only in the hidden view (st.f === 'hid', reached from Settings); everywhere else vis() skips them.
  let l = st.f === 'hid' ? hidden() : vis();
  if (st.f && st.f !== 'hid') l = l.filter(FILT[st.f]);
  else if (st.sec) l = l.filter(b => b.sec === st.sec && (!st.top || b.top === st.top));
  // Pinned first (most recently pinned on top), then newest. Search results keep relevance order.
  if (!st.q) return l.sort((a, b) => (b.pin || 0) - (a.pin || 0) || b.ts - a.ts);
  if (st.fused) { const m = new Map(l.map(b => [b.id, b])); return st.fused.map(i => m.get(i)).filter(Boolean); }
  return kw(l, st.q);
}

const ic = n => `<svg><use href="#i-${n}"/></svg>`;
const hue = s => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return h; };

// Collapsed sections (Set of section names), remembered on this device.
const LS = { get: k => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };
st.collapsed = new Set((() => { try { return JSON.parse(LS.get('sw-col') || '[]'); } catch { return []; } })());
const saveCollapsed = () => LS.set('sw-col', JSON.stringify([...st.collapsed]));

function side() {
  const all = vis(), { t } = index(all), secs = {};
  for (const x of Object.values(t)) (secs[x.sec] ??= []).push(x);
  const n = k => all.filter(FILT[k]).length, pins = all.filter(b => b.pin).length;
  const on = (s, p) => st.sec === s && st.top === p && !st.f ? ' on' : '';
  const it = (cls, attrs, label, n, icon = '') => `<button class="it${cls}" ${attrs}>${icon}<span>${esc(label)}</span><i>${n}</i></button>`;
  const fi = (k, cls, icon) => { const c = n(k); return c ? it(cls + (st.f === k ? ' on' : ''), `data-f="${k}"`, FLBL[k], c, ic(icon)) : ''; };
  const anyCollapsed = st.collapsed.size > 0;
  let h = `<div class="tree-top">`
    + it(st.sec || st.f ? '' : ' on', 'data-s="" data-p=""', 'All sites', all.length, ic('grid'))
    + fi('pend', ' warn', 'clock') + fi('iss', ' bad', 'alert') + fi('watch', '', 'radar')
    + `<button class="it collapseall" title="${anyCollapsed ? 'Expand all sections' : 'Collapse all topics'}" data-collapseall="${anyCollapsed ? '0' : '1'}">${ic(anyCollapsed ? 'expand' : 'collapse')}<span>${anyCollapsed ? 'Expand all' : 'Collapse all'}</span></button>`
    + `</div>`;
  // Pinned topics: shortcuts at the top of the sidebar, in the order they were pinned.
  const byKey = new Map(Object.values(t).map(x => [pkey(x.sec, x.top), x]));
  const pinned = [...st.ptop].map(k => byKey.get(k)).filter(Boolean);
  if (pinned.length) {
    h += `<div class="grp pins"><div class="glbl">${ic('pin')}Pinned topics</div>`;
    for (const x of pinned) h += `<div class="toprow"><button class="it top${on(x.sec, x.top)}" data-s="${esc(x.sec)}" data-p="${esc(x.top)}"><span>${esc(x.top)}</span><small>${esc(x.sec)}</small><i>${x.ids.length}</i></button>${topPin(x)}</div>`;
    h += '</div>';
  }
  for (const s of Object.keys(secs).sort((a, b) => a === 'Unsorted' ? 1 : b === 'Unsorted' ? -1 : a.localeCompare(b))) {
    const cnt = secs[s].reduce((a, x) => a + x.ids.length, 0);
    const col = st.collapsed.has(s);
    h += `<div class="grp${col ? ' col' : ''}">`;
    // Section row: a separate chevron button (collapse only) + the section label button (navigate)
    h += `<div class="secrow">`;
    h += `<button class="chevbtn" data-toggle="${esc(s)}" aria-label="${col ? 'Expand' : 'Collapse'} ${esc(s)}" title="${col ? 'Expand' : 'Collapse'}">${ic('chevron')}</button>`;
    h += `<button class="it sec${on(s, '')}" data-s="${esc(s)}" data-p="">${esc(s)}<i>${cnt}</i></button>`;
    h += `</div>`;
    if (!col) for (const x of secs[s].sort((a, b) => b.ids.length - a.ids.length))
      h += `<div class="toprow">${it(' top' + on(s, x.top), `data-s="${esc(s)}" data-p="${esc(x.top)}"`, x.top, x.ids.length)}${topPin(x)}</div>`;
    h += '</div>';
  }
  st.pins = pins;
  $('#tree').innerHTML = h;
  $('#secs').innerHTML = Object.keys(secs).map(s => `<option value="${esc(s)}">`).join('');
  $('#tops').innerHTML = Object.values(t).map(x => `<option value="${esc(x.top)}">`).join('');
}

function topPin(x) {
  const on = st.ptop.has(pkey(x.sec, x.top));
  return `<button class="pinbtn" data-ptop="${esc(pkey(x.sec, x.top))}" aria-pressed="${on}" title="${on ? 'Unpin topic' : 'Pin topic to the top'}" aria-label="${on ? 'Unpin' : 'Pin'} ${esc(x.top)}">${ic('pin')}</button>`;
}

const hideBtn = b => `<button class="ib" data-hide="${b.id}" aria-pressed="${!!b.hid}" title="${b.hid ? 'Unhide: show this card everywhere again' : 'Hide: remove from every view (find it in Settings)'}" aria-label="${b.hid ? 'Unhide' : 'Hide'}">${ic(b.hid ? 'eye' : 'eyeoff')}</button>`;
const pinBtn = b => `<button class="ib" data-pin="${b.id}" aria-pressed="${!!b.pin}" title="${b.pin ? 'Unpin' : 'Pin to top of its category'}" aria-label="${b.pin ? 'Unpin' : 'Pin'}">${ic('pin')}</button>`;
// Images load straight from each site; no referrer is sent. Broken or tiny images are removed (see load/error listeners).
const pic = (u, cls = '') => `<img${cls} src="${safe(u)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer">`;
const letter = h => esc((h[0] || '?').toUpperCase());
// Banner: the site's preview image, or a coloured placeholder with its icon (letter if the icon fails too).
// Images that failed before (see badimg.js) are skipped, so the site isn't asked again on every visit.
const banner = (b, h) => { const img = BI.src(b.img), ico = BI.src(b.ico); return img
  ? `<div class="pv" style="--h:${hue(h)}" data-l="${letter(h)}">${pic(img)}</div>`
  : `<div class="pv ph" style="--h:${hue(h)}">${ico ? pic(ico) : ''}<span>${letter(h)}</span></div>`; };
// Address-watch status chip on the banner; clicking it opens the watch details.
const WEEK = 7 * 864e5;
const wchip = b => {
  const c = b.wv ? ['rv', 'alert', 'New address found']
    : b.wd ? ['dn', 'alert', 'Unreachable']
      : b.wch && Date.now() - b.wch < WEEK ? ['up', 'check', 'Address updated']
        : b.w ? ['on', 'radar', 'Watching'] : null;
  return c ? `<button class="wc ${c[0]}" data-wd="${b.id}" title="Address watch details">${ic(c[1])}<span>${c[2]}</span></button>` : '';
};
const watchBtn = b => `<button class="ib" data-w="${b.id}" aria-pressed="${!!b.w}" title="${b.w ? 'Stop watching the address' : 'Watch the address: check every night if the site moved'}" aria-label="${b.w ? 'Stop watching address' : 'Watch address'}">${ic('radar')}</button>`;
const selBox = b => `<label class="sel" title="Select"><input type="checkbox" class="selc" data-sel="${b.id}"${libSel.sel.has(b.id) ? ' checked' : ''} aria-label="Select ${esc(b.t)}"></label>`;
const card = b => { const h = host(b.url); return `<article class="card${b.pin ? ' pinned' : ''}${libSel.sel.has(b.id) ? ' selected' : ''}" data-cid="${b.id}">
${wchip(b)}${selBox(b)}${banner(b, h)}
<div class="hd"><div class="av" style="--h:${hue(h)}">${esc((h[0] || '?').toUpperCase())}${BI.src(b.ico) ? pic(BI.src(b.ico)) : ''}</div><div class="hb">
<a class="t" href="${safe(b.url)}" target="_blank" rel="noopener noreferrer">${esc(b.t)}</a><div class="host">${esc(h)}</div></div></div>
${b.d ? `<p class="d">${esc(b.d)}</p>` : ''}
${b.tags?.length ? `<div class="tg">${b.tags.map(x => `<span>${esc(x)}</span>`).join('')}</div>` : ''}
<div class="ft">${b.pend ? '<span class="chip">Waiting for AI</span>' : `<span class="cat">${esc(b.sec)} · ${esc(b.top)}</span>`}
<div class="ca">${watchBtn(b)}${pinBtn(b)}${hideBtn(b)}<button class="ib" data-e="${b.id}" title="Edit" aria-label="Edit">${ic('edit')}</button><button class="ib del" data-x="${b.id}" title="Delete" aria-label="Delete">${ic('trash')}</button></div></div></article>`; };

const empty = (icon, title, text) => `<div class="empty"><span class="badge">${ic(icon)}</span><h3>${esc(title)}</h3><p>${esc(text)}</p></div>`;

function list() {
  const l = items(), show = l.slice(0, st.lim);
  $('#vt').textContent = st.q ? `Results for “${st.q}”` : st.f ? FLBL[st.f] : st.top || st.sec || 'All sites';
  const n = `${l.length} ${l.length === 1 ? 'site' : 'sites'}`;
  $('#vs').textContent = [st.top && !st.q ? `${st.sec} · ${n}` : n, !st.q && !st.sec && !st.f && st.pins ? `${st.pins} pinned` : '', st.synced && `Synced ${st.synced}`].filter(Boolean).join(' · ');
  $('#hidBar').hidden = st.f !== 'hid';
  const miss = st.imgOk === false && vis().filter(b => b.img === undefined).length;
  $('#imgBar').hidden = !miss;
  if (miss) $('#imgN').textContent = `${miss} ${miss === 1 ? 'site has' : 'sites have'} no preview yet.`;
  queueMicrotask(selUpdate); // "Select all N" follows the list on screen
  $('#cards').innerHTML = l.length
    ? `<div class="grid">${show.map(card).join('')}</div>${l.length > show.length ? '<div class="more"><button id="more" class="btn">Show more</button></div>' : ''}`
    : st.f === 'hid' ? empty('eyeoff', 'No hidden cards', 'Use the hide button on any card. Hidden cards disappear everywhere and only show up here.')
    : st.q ? empty('search', 'No matches', 'Press Enter to also search by meaning.')
      : empty('book', 'Nothing saved yet', 'Click the toolbar icon on any page, press Alt+Shift+S, or use Add.');
}
const render = () => {
  for (const id of libSel.sel) if (!S.bm[id] || S.bm[id].del) libSel.sel.delete(id); // deleted elsewhere (e.g. a sync)
  side(); list(); selUpdate();
};

/* ---------- selection (Library and Reels share one action bar) ---------- */
// A provider describes one view's selectable cards: what is visible, where they can move, and how.
const libSel = {
  sel: new Set(),
  noun: n => n === 1 ? 'site' : 'sites',
  root: () => $('#cards'),
  attr: 'sel',
  visible: () => items().slice(0, st.lim).map(b => b.id),
  // Existing topics only, grouped by section (moving never creates a topic).
  targets() {
    const by = {};
    for (const x of Object.values(index(vis()).t)) (by[x.sec] ??= []).push(x);
    return Object.keys(by).sort((a, b) => a === 'Unsorted' ? 1 : b === 'Unsorted' ? -1 : a.localeCompare(b))
      .flatMap(s => by[s].sort((a, b) => a.top.localeCompare(b.top)).map(x => ({ key: pkey(x.sec, x.top), label: x.top, group: x.sec, n: x.ids.length })));
  },
  current(ids) { const k = new Set(ids.map(id => S.bm[id] && pkey(S.bm[id].sec, S.bm[id].top))); return k.size === 1 ? [...k][0] : ''; },
  label: key => key.split('\u001f').join(' › '),
  async move(ids, key) { const [sec, top] = key.split('\u001f'); const u = await moveTo(ids, sec, top); render(); return u; },
  async undoMove(u) { await applyMoves(u); render(); },
  async del(ids) { const s = await removeMany(ids); render(); return s; },
  async restore(s) { await restore(s); render(); },
};
const SEL = { lib: libSel, reels: RV.selection };
const prov = () => SEL[st.view];
let anchor = null; // last clicked checkbox, for Shift-click ranges

function selUpdate() {
  const p = prov(), n = p?.sel.size || 0;
  document.body.classList.toggle('selecting', n > 0);
  $('#selbar').hidden = !n;
  if (!n) return;
  $('#selN').textContent = `${n} selected`;
  const vis = p.visible(), all = vis.length > 0 && vis.every(id => p.sel.has(id));
  $('#selAll').textContent = all ? 'Select none' : `Select all ${vis.length}`;
  $('#selAll').dataset.all = all ? '1' : '';
}
// Reflect the selection on cards already on screen, without a full re-render.
function selPaint(p) {
  p.root().querySelectorAll(`[data-${p.attr}]`).forEach(i => {
    const on = p.sel.has(i.dataset[p.attr]);
    i.checked = on;
    i.closest('.card,.rcard')?.classList.toggle('selected', on);
  });
  selUpdate();
}
function selToggle(p, id, on, shift) {
  const vis = p.visible();
  if (shift && anchor && anchor.p === p && vis.includes(anchor.id) && vis.includes(id)) {
    const [a, b] = [vis.indexOf(anchor.id), vis.indexOf(id)].sort((x, y) => x - y);
    for (const x of vis.slice(a, b + 1)) on ? p.sel.add(x) : p.sel.delete(x);
  } else on ? p.sel.add(id) : p.sel.delete(id);
  anchor = { p, id };
  selPaint(p);
}
function selClear() { const p = prov(); if (!p) return; p.sel.clear(); anchor = null; selPaint(p); }

// Checkbox clicks (Shift extends a range).
document.addEventListener('click', e => {
  const i = e.target.closest('input[data-sel],input[data-rsel]');
  if (!i) return;
  const p = i.dataset.sel ? libSel : RV.selection;
  selToggle(p, i.dataset.sel || i.dataset.rsel, i.checked, e.shiftKey);
});
// While selecting, a click anywhere on a card toggles it instead of opening it.
document.addEventListener('click', e => {
  if (!document.body.classList.contains('selecting')) return;
  const c = e.target.closest('#cards .card,#reelCards .rcard');
  if (!c || e.target.closest('button,a.ib,a.elink,input,label.sel,details,summary')) return;
  e.preventDefault();
  const i = c.querySelector('input[data-sel],input[data-rsel]');
  if (!i) return;
  const p = i.dataset.sel ? libSel : RV.selection;
  selToggle(p, i.dataset.sel || i.dataset.rsel, !i.checked, e.shiftKey);
}, true);

$('#selX').onclick = selClear;
$('#selAll').onclick = () => {
  const p = prov();
  if ($('#selAll').dataset.all) p.sel.clear(); else p.visible().forEach(id => p.sel.add(id));
  selPaint(p);
};
$('#selDel').onclick = async () => {
  const p = prov(), ids = [...p.sel], n = ids.length;
  if (!n || !confirm(`Delete ${n} ${p.noun(n)}?`)) return;
  p.sel.clear(); anchor = null;
  const snap = await p.del(ids);
  selUpdate();
  toast(`Deleted ${n} ${p.noun(n)}`, { label: 'Undo', fn: async () => { await p.restore(snap); toast('Restored'); } });
};

/* Move picker: existing topics (Library) or categories (Reels). Type to filter. */
function mvRender() {
  const p = prov(), q = $('#mvQ').value.trim().toLowerCase(), cur = p.current([...p.sel]);
  const opts = p.targets().filter(o => !q || `${o.group} ${o.label}`.toLowerCase().includes(q));
  let h = '', g = null;
  for (const o of opts) {
    if (o.group !== g) { g = o.group; h += `<div class="mvg">${esc(g)}</div>`; }
    h += `<button type="button" class="mvo" role="option" data-mv="${esc(o.key)}"${o.key === cur ? ' disabled aria-disabled="true"' : ''}><span>${esc(o.label)}</span><i>${o.n}</i></button>`;
  }
  $('#mvList').innerHTML = h || `<p class="mvnone">No topic matches “${esc(q)}”.</p>`;
}
$('#selMove').onclick = () => {
  const p = prov(), n = p.sel.size;
  $('#mvT').textContent = `Move ${n} ${p.noun(n)} to`;
  $('#mvQ').value = '';
  $('#mvQ').placeholder = st.view === 'reels' ? 'Find a category' : 'Find a topic';
  $('#mvQ').closest('label').hidden = st.view === 'reels';
  mvRender();
  $('#dMove').showModal();
  if (st.view !== 'reels' && matchMedia('(hover:hover)').matches) $('#mvQ').focus();
};
$('#mvQ').oninput = mvRender;
$('#mvQ').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); $('#mvList .mvo:not([disabled])')?.click(); } };
$('#mvList').addEventListener('click', async e => {
  const b = e.target.closest('[data-mv]');
  if (!b || b.disabled) return;
  const p = prov(), ids = [...p.sel], n = ids.length, key = b.dataset.mv;
  $('#dMove').close();
  p.sel.clear(); anchor = null;
  const undo = await p.move(ids, key);
  selUpdate();
  toast(`Moved ${n} ${p.noun(n)} to ${p.label(key)}`, undo.length ? { label: 'Undo', fn: async () => { await p.undoMove(undo); toast('Move undone'); } } : undefined);
});

/* ---------- actions ---------- */
/** Background syncs are silent (spinner only); a manual sync also confirms with a toast. */
let syncing = false;
const reelsRefresh = () => { if (st.view === 'reels') RV.render(); };
/** Analyse pending reels in the background of this page (never blocks the UI). */
const reelsTick = () => retryReels().then(n => n && reelsRefresh()).catch(() => {});

async function doSync(manual) {
  const c = await getCfg();
  if (!c.gh) return manual && toast('Add a GitHub token in Settings to sync');
  if (syncing) return;
  syncing = true;
  $('#sy').classList.add('spin');
  try {
    await sync();
    await retry();
    reelsTick();
    st.synced = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    await tx(() => 0);
    render();
    if (st.view === 'reels') RV.render();
    if (manual) toast('Synced');
  } catch (e) { toast(`Sync failed: ${e.message}`); }
  finally { syncing = false; $('#sy').classList.remove('spin'); }
  runBackfill(false); // fills previews for sites saved elsewhere (e.g. from the phone)
}

async function search(deep) {
  if (st.view === 'reels') return RV.search($('#q').value.trim());
  st.q = $('#q').value.trim();
  st.fused = null;
  st.lim = 120;
  if (deep && st.q) {
    const c = await getCfg();
    if (c.gem) await busy('Searching by meaning', async () => {
      const sem = (await semantic(c, st.q, 30)).map(x => x[0]);
      st.fused = rrf([kw(st.f === 'hid' ? hidden() : vis(), st.q).map(b => b.id), sem]);
    });
  }
  list();
}

async function doAsk(q) {
  const c = await getCfg(), out = $('#ans');
  if (!c.gem) return toast('Add your Gemini key in Settings');
  $('#aq').value = q;
  $('#ex').hidden = true;
  out.innerHTML = '<div class="dots" aria-label="Thinking"><i></i><i></i><i></i></div>';
  try {
    const r = await ask(c, q);
    const ids = r.ids.length ? r.ids : r.hits || [];
    out.innerHTML = `<div class="ans">${esc(r.a)}</div>${ids.length ? `<p class="lbl">${r.ids.length ? 'Sources' : 'Closest saved sites'}</p>` : ''}<div class="grid">${ids.map(i => S.bm[i]).filter(Boolean).map(card).join('')}</div>`;
  } catch (e) { out.innerHTML = empty('spark', 'Could not answer', e.message); }
}

function openEdit(id) {
  const b = S.bm[id], f = $('#fEdit').elements;
  $('#dEdit').dataset.id = id;
  f.url.value = b.url; f.t.value = b.t; f.d.value = b.d || ''; f.tags.value = (b.tags || []).join(', ');
  f.sec.value = b.sec; f.top.value = b.top;
  $('#dEdit').showModal();
}

/** Key status badge: ok = tested and working, no = missing, er = test failed. */
const badge = (id, s, text) => { const e = $(id); e.className = 'st ' + s; e.textContent = text; };
async function openSettings() {
  const c = await getCfg(), f = $('#fSet').elements;
  for (const k of ['gh', 'gem', 'gen', 'deny']) { f[k].value = c[k]; f[k].type = ['gh', 'gem'].includes(k) ? 'password' : 'text'; }
  badge('#sGh', c.gh ? (c.gist ? 'ok' : '') : 'no', c.gh ? (c.gist ? 'Connected' : 'Not tested') : 'Missing');
  badge('#sGem', c.gem ? '' : 'no', c.gem ? 'Not tested' : 'Missing');
  // Open the guide for whatever is missing, so first-time setup shows the steps straight away.
  const [dGh, dGem] = $('#fSet').querySelectorAll('.key details');
  dGh.open = !c.gh; dGem.open = !c.gem;
  $('#gistInfo').innerHTML = c.gist
    ? `Your bookmarks are stored in <a href="https://gist.github.com/${esc(c.gist)}" target="_blank" rel="noopener">this secret Gist</a>. Nothing to set up here.`
    : 'Add a GitHub token above and press Save. Stashwise then creates a secret Gist named <i>AI Bookmark Vault data</i>, or finds the one you already have.';
  $('#info').textContent = `This device: ${S.dev} · ${live().length} sites · ${Object.keys(S.q).length} waiting for AI`;
  const hn = hidden().length;
  $('#hidN').textContent = hn ? `${hn} hidden ${hn === 1 ? 'card is' : 'cards are'} kept out of every view, search and Ask AI.` : 'Nothing is hidden. Use the eye button on a card to hide it.';
  $('#showHid').disabled = !hn;
  $('#dSet').showModal();
}

const form = () => Object.fromEntries(new FormData($('#fSet')));

/** Settings > Show hidden cards: a hidden-only view. Any sidebar click (or Back) leaves it, so hidden cards stay hidden by default. */
function showHidden() {
  $('#dSet').close('x'); // 'x' = not "Save": closing must not re-save the form
  if (st.view !== 'lib') document.querySelector('[data-v=lib]').click();
  st.f = 'hid'; st.sec = st.top = ''; st.q = ''; st.fused = null; $('#q').value = '';
  nav(false); render(); $('main').scrollTop = 0;
}

/* ---------- events ---------- */
document.addEventListener('click', e => {
  const t = e.target.closest('button');
  if (!t) return;
  if (t.dataset.pin) {
    const id = t.dataset.pin, on = !S.bm[id]?.pin;
    pin(id, on).then(() => {
      render();
      document.querySelectorAll(`#ans [data-pin="${id}"]`).forEach(x => x.closest('.card').outerHTML = card(S.bm[id]));
      toast(on ? 'Pinned to the top of its category' : 'Unpinned');
    });
  }
  else if (t.dataset.hide) {
    const id = t.dataset.hide, on = !S.bm[id]?.hid;
    hide(id, on).then(() => {
      render();
      document.querySelectorAll(`#ans [data-hide="${id}"]`).forEach(x => x.closest('.card')?.remove()); // Ask AI sources
      toast(on ? 'Card hidden. Bring it back from Settings → Show hidden cards.' : 'Card is visible again',
        on ? { label: 'Undo', fn: () => hide(id, false).then(render) } : undefined);
    });
  }
  else if (t.dataset.act === 'hidX') { st.f = ''; render(); $('main').scrollTop = 0; }
  else if (t.id === 'showHid') showHidden();
  else if (t.dataset.act === 're') { nav(false); $('#re').click(); }
  else if (t.dataset.act === 'getx') openGet();
  else if (t.dataset.act === 'cl') openLog();
  else if (t.dataset.act === 'img') enableImages();
  else if (t.dataset.act === 'imgX') { st.imgOk = null; list(); }
  else if (t.closest('#ex')) doAsk(t.textContent);
  else if (t.dataset.e) openEdit(t.dataset.e);
  else if (t.dataset.x) { if (confirm('Delete this bookmark?')) remove(t.dataset.x).then(() => { render(); toast('Deleted'); }); }
  else if (t.id === 'more') { st.lim += 120; list(); }
  else if (t.dataset.w) withPerm(() => toggleWatch(t.dataset.w));
  else if (t.dataset.wd) openWatch(t.dataset.wd);
  else if (t.dataset.wa) watchAct(t.dataset.wa, t.dataset.v);
  else if (t.dataset.ptop !== undefined) {
    const k = t.dataset.ptop, on = !st.ptop.has(k);
    on ? st.ptop.add(k) : st.ptop.delete(k);
    set({ ptop: [...st.ptop] });
    side();
    toast(on ? `Pinned “${k.split('\u001f')[1]}” to the top` : 'Topic unpinned');
  }
  else if (t.closest('#tree')) {
    // Chevron button: toggle collapse only, no navigation
    if (t.dataset.toggle !== undefined) {
      const sec = t.dataset.toggle;
      if (st.collapsed.has(sec)) st.collapsed.delete(sec); else st.collapsed.add(sec);
      saveCollapsed(); side(); return;
    }
    // Collapse all / Expand all
    if (t.dataset.collapseall !== undefined) {
      const { t: topics } = index(vis()), secs = {};
      for (const x of Object.values(topics)) secs[x.sec] = true;
      if (t.dataset.collapseall === '1') Object.keys(secs).forEach(s => st.collapsed.add(s));
      else st.collapsed.clear();
      saveCollapsed(); side(); return;
    }
    st.f = t.dataset.f || ''; st.sec = t.dataset.s || ''; st.top = t.dataset.p || '';
    // Clicking a section always expands it so its topics are visible
    if (st.sec && !st.top && st.collapsed.delete(st.sec)) saveCollapsed();
    if (st.view !== 'lib') document.querySelector('[data-v=lib]').click();
    nav(false); render(); $('main').scrollTop = 0;
  }
});

/* Site previews */
// Permission request must come straight from the click (no await before it), or the browser refuses.
function enableImages() {
  IM.ask().then(async ok => {
    if (!ok) return toast('Permission declined. New saves still get previews.');
    st.imgOk = true;
    list();
    await runBackfill(true);
  }).catch(e => toast('Could not request permission: ' + e.message));
}
async function runBackfill(manual) {
  if (!st.imgOk) return;
  if (manual) toast('Fetching site previews…');
  const n = await IM.backfill().catch(() => 0);
  await tx(() => 0);
  render();
  if (manual) toast(n ? `Added ${n} preview ${n === 1 ? 'image' : 'images'}` : 'Done. No new preview images found.');
}
/* Get extension: download + install guide */
const GX = {
  chrome: { page: 'chrome://extensions', dev: '<b>Developer mode</b> (switch at the top right)' },
  brave: { page: 'brave://extensions', dev: '<b>Developer mode</b> (switch at the top right)' },
  edge: { page: 'edge://extensions', dev: '<b>Developer mode</b> (switch in the left panel; on narrow windows open the ☰ menu first)' },
};
const detect = () => navigator.brave ? 'brave' : /Edg\//.test(navigator.userAgent) ? 'edge' : /Firefox\//.test(navigator.userAgent) ? 'firefox' : 'chrome';
const copyBtn = t => `<button type="button" class="cp" data-copy="${esc(t)}" title="Copy">${ic('copy')}<code>${esc(t)}</code></button>`;
function gxRender(br) {
  document.querySelectorAll('#gxTabs button').forEach(b => b.classList.toggle('on', b.dataset.b === br));
  const keep = '<small>Keep this folder; the browser runs the extension from it. Don\'t delete or move it.</small>';
  const after = [
    'Pin it: click the puzzle-piece icon in the toolbar, then the pin next to <b>Stashwise</b>.',
    'Stashwise opens by itself. In <b>Settings</b>, paste the <b>same GitHub token</b> you use on your other devices, plus your Gemini key. Your bookmarks sync in.',
  ];
  const steps = br === 'firefox' ? [
    `Download the zip and extract it (right-click → <b>Extract All</b>).`,
    `Open ${copyBtn('about:debugging#/runtime/this-firefox')} in a new tab. Paste it into the address bar; pages can't open it for you.`,
    'Click <b>Load Temporary Add-on…</b> and select the <b>manifest.json</b> file inside the extracted folder.',
    ...after,
    '<small>Firefox removes temporary add-ons when it closes, so you repeat step 3 after each restart. Permanent installs in Firefox need the add-on to be signed by Mozilla.</small>',
  ] : [
    `Download the zip and extract it (right-click → <b>Extract All</b>). ${keep}`,
    `Open ${copyBtn(GX[br].page)} in a new tab. Paste it into the address bar; pages can't open it for you.`,
    `Turn on ${GX[br].dev}.`,
    'Click <b>Load unpacked</b> and select the extracted folder (the one that contains <code>manifest.json</code>).',
    ...after,
    '<small>An "Errors" button with a warning that <code>background.scripts</code> requires manifest version 2 is expected. That line is there for Firefox and is harmless.</small>',
  ];
  const note = steps.pop(); // last entry is a note, not a step
  $('#gxSteps').innerHTML = steps.map(s => `<li>${s}</li>`).join('');
  $('#gxNote').innerHTML = note;
}
function openGet() {
  const s = V.last();
  $('#gxVer').textContent = V.isExt
    ? (s?.outdated ? `A newer version is out: ${V.label(s.latest)}` : `Latest build: ${V.label(s?.latest) || 'checking…'}`)
    : `Latest build: ${V.label(s?.mine) || 'always the newest version from GitHub'}`;
  $('#gxState').innerHTML = !V.isExt ? 'You\'re using the web app, which always runs the latest version.'
    : !s ? 'Checking for updates…'
      : s.outdated ? `<b class="upwarn">Update available.</b> You have ${esc(V.label(s.mine))}; the latest is ${esc(V.label(s.latest))}. Download the zip and follow the steps under <i>Updating to a new version</i>.`
        : !s.mine.sha ? `This is a development copy (${esc(V.label(s.mine))}), so it can't be compared with the published build.`
          : !s.latest ? `You have ${esc(V.label(s.mine))}. Couldn't reach the website to check for a newer one.`
            : `You have the latest version: ${esc(V.label(s.mine))}.`;
  $('#gxUpd').open = !!s?.outdated;
  gxRender(detect());
  nav(false);
  if ($('#dLog').open) $('#dLog').close();
  $('#dGet').showModal();
}

/* What's new + update check (the extension compares its own build with the one on the website) */
const DAY = d => String(d || '').slice(0, 10);
function logRender() {
  const s = V.last(), mine = s?.mine;
  $('#logMe').textContent = !s ? 'Checking for updates…'
    : V.isExt ? (s.outdated ? `This extension: ${V.label(mine)}.` : !mine.sha ? `Development copy: ${V.label(mine)}.` : s.latest ? `This extension: ${V.label(mine)}, the latest version.` : `This extension: ${V.label(mine)}. Couldn't reach the website to check for updates.`)
      : `Web app: ${V.label(mine) || 'latest version'}. The web app always runs the newest version.`;
  $('#logUp').innerHTML = s?.outdated ? `<div class="upnew" role="status">
    <p><b>A new version is available</b> (${esc(V.label(s.latest))}).</p>
    <ol class="guide sm"><li>Download the new zip.</li><li>Extract it <b>into the same folder</b> as before, replacing the old files.</li><li>On the extensions page, click <b>reload ↻</b> on the Stashwise card.</li></ol>
    <div class="row"><a class="btn pri sm" href="${V.ZIP_URL}" target="_blank" rel="noopener">${ic('dl')}Download stashwise.zip</a><a class="btn ghost sm" href="${V.APP_URL}" target="_blank" rel="noopener">Open the website</a></div></div>` : '';
  const log = s?.log || [];
  let marked = false;
  $('#logList').innerHTML = log.length ? log.map(e => {
    const isNew = s.outdated && mine.date && DAY(e.date) > DAY(mine.date);
    const yours = V.isExt && !isNew && !marked && mine.version && (marked = true);
    return `<section class="logent"><h3>${e.version ? `v${esc(e.version)}` : ''}<span>${esc(V.day(e.date))}</span>${isNew ? '<em class="chip new">New</em>' : yours ? '<em class="chip yours">Your version</em>' : ''}</h3>
      <ul>${(e.changes || []).map(c => `<li>${esc(c)}</li>`).join('')}</ul></section>`;
  }).join('') : '<p class="hint">No release notes found.</p>';
}
function openLog() {
  nav(false);
  logRender();
  if (!$('#dLog').open) $('#dLog').showModal();
  if (!V.last()) updCheck().then(logRender);
}
let lastCheck = 0;
async function updCheck() {
  lastCheck = Date.now();
  const s = await V.check().catch(() => null);
  if (!s) return;
  document.querySelectorAll('.dot').forEach(d => { d.hidden = !s.outdated; });
  const gx = $('#getx');
  gx.classList.toggle('upd', s.outdated);
  gx.querySelector('span').textContent = s.outdated ? 'Update available' : 'Get extension';
  gx.title = s.outdated ? `A new version is out (${V.label(s.latest)}). Click for the update steps.` : 'Download the browser extension and install guide';
  $('#cl').title = s.outdated ? 'What\'s new: a new version is available' : 'What\'s new: latest changes and your version';
  // Say it once per new build, not on every visit.
  if (s.outdated && LS.get('sw-upd-seen') !== s.latest.sha) {
    LS.set('sw-upd-seen', s.latest.sha);
    toast('A new version of Stashwise is available', { label: 'What\'s new', fn: openLog });
  }
}
$('#cl').onclick = openLog;
$('#getx').onclick = openGet;
$('#gxTabs').addEventListener('click', e => { const b = e.target.closest('[data-b]'); if (b) gxRender(b.dataset.b); });
$('#gxSteps').addEventListener('click', e => {
  const b = e.target.closest('[data-copy]');
  if (!b) return;
  navigator.clipboard.writeText(b.dataset.copy).then(() => toast('Copied. Paste it into the address bar.'), () => toast('Copy failed. Select the text and copy it.'));
});

/* Address watch */
// Checks need the all-sites permission (same one as previews). Must be requested inside the click, before any await.
function withPerm(f) {
  if (st.imgOk !== false) return f(); // granted, or the PWA (where the desktop extension does the checking)
  IM.ask().then(ok => {
    if (!ok) return toast('Permission is needed to check websites.');
    st.imgOk = true;
    f();
    runBackfill(false);
  }).catch(e => toast('Could not request permission: ' + e.message));
}
const RES = {
  ok: 'Reachable. The address has not changed.',
  moved: r => `Address updated to ${host(r.to)}`,
  review: r => `Possible new address: ${host(r.to)}. Review it on the card.`,
  fail: 'Not reachable right now. Nightly checks will keep trying.',
  unknown: 'Couldn\'t check: the site blocks automated visits. It will be tried again tonight.',
};
const say = r => { const m = RES[r?.st]; toast(typeof m === 'function' ? m(r) : m || 'Check finished'); };
async function checkNow(id) {
  if (!X?.permissions) return toast('Checks run in the desktop extension.');
  toast('Checking the address…');
  const r = await W.checkOne(id).catch(() => null);
  await tx(() => 0);
  render();
  if ($('#dWatch').open) openWatch(id);
  say(r);
}
async function toggleWatch(id) {
  const on = !S.bm[id]?.w;
  await W.setWatch(id, on);
  render();
  if (!on) return toast('Stopped watching this address');
  if (X?.permissions) checkNow(id);
  else toast('Watching. Your desktop extension checks it every night.');
}
const ago = t => { const m = Math.round((Date.now() - t) / 60e3); return m < 2 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(t).toLocaleDateString(); };
const LAST = { ok: 'reachable, address unchanged', moved: 'address updated', review: 'possible new address found', fail: 'not reachable', unknown: 'could not check (bot protection)' };
async function openWatch(id) {
  const b = S.bm[id];
  if (!b) return;
  const ws = await W.watchState(), last = ws.chk[id], fails = ws.f[id] || 0, ext = !!X?.permissions;
  const link = u => `<a href="${safe(u)}" target="_blank" rel="noopener noreferrer">${esc(u)}</a>`;
  $('#dWatch').dataset.id = id;
  $('#wBody').innerHTML = `
    <p class="wt"><b>${esc(b.t)}</b><br>${link(b.url)}</p>
    <label class="sw"><input type="checkbox" data-wt ${b.w ? 'checked' : ''}><span>Watch this address every night</span></label>
    <p class="hint">${ext
      ? 'Checked once a night between 1 and 5 am (or when you next open the browser). One request, no cookies, no AI.'
      : 'Your desktop extension does the checking; changes show up here after a sync.'}</p>
    ${last ? `<p class="hint">Last check on this device: ${ago(last.at)}, ${LAST[last.st] || last.st}${last.why ? ` (${esc(last.why)})` : ''}.${fails ? ` Failed ${fails} night${fails > 1 ? 's' : ''} in a row.` : ''}</p>` : ''}
    ${b.wv ? `<div class="wbox rv"><b>New address found</b><p>${esc(b.wv.why)}:</p><p>${link(b.wv.to)}</p>
      <p class="hint">It wasn't switched automatically because the new site doesn't clearly match the saved one. Open it to check before you switch.</p>
      <div class="row"><button type="button" class="btn pri" data-wa="accept">Use new address</button><button type="button" class="btn ghost" data-wa="reject">Keep current</button></div></div>` : ''}
    ${b.wd ? `<div class="wbox dn"><b>Unreachable since ${new Date(b.wd).toLocaleDateString()}</b><p>The site hasn't answered for ${FAILS_TXT} nights and doesn't forward anywhere. If you know its new address, paste it in Edit.</p></div>` : ''}
    ${b.wch && Date.now() - b.wch < WEEK && b.hist?.[0] ? `<div class="wbox up"><b>Address updated ${ago(b.wch)}</b><p>Moved from ${esc(host(b.hist[0].u))} to ${esc(host(b.url))}.</p></div>` : ''}
    ${b.hist?.length ? `<p class="lbl">Previous addresses</p><div class="list">${b.hist.map(h => `<div class="hrow"><span>${esc(h.u)}<br><small>until ${new Date(h.at).toLocaleDateString()}</small></span><button type="button" class="btn ghost" data-wa="restore" data-v="${esc(h.u)}">Restore</button></div>`).join('')}</div>` : ''}`;
  $('#wChk').hidden = !ext;
  if (!$('#dWatch').open) $('#dWatch').showModal();
}
const FAILS_TXT = '3';
async function watchAct(a, v) {
  const id = $('#dWatch').dataset.id;
  if (a === 'accept') { await W.accept(id); toast('Address updated'); }
  else if (a === 'reject') { await W.reject(id); toast('Kept the current address. That new address won\'t be suggested again.'); }
  else if (a === 'restore') { await W.setUrl(id, v); toast('Previous address restored'); }
  await tx(() => 0);
  render();
  openWatch(id);
}
$('#wBody').addEventListener('change', e => {
  if (!e.target.matches('[data-wt]')) return;
  const id = $('#dWatch').dataset.id;
  if (e.target.checked && st.imgOk === false) { e.target.checked = false; return withPerm(() => toggleWatch(id).then(() => openWatch(id))); }
  toggleWatch(id).then(() => openWatch(id));
});
$('#wChk').onclick = () => withPerm(() => checkNow($('#dWatch').dataset.id));

// A broken (or tracking-pixel-sized) preview turns its banner into the letter placeholder.
const toPh = pv => { pv.classList.add('ph'); pv.innerHTML = `<span>${esc(pv.dataset.l || '?')}</span>`; };
document.addEventListener('error', e => {
  const i = e.target;
  if (i.tagName !== 'IMG') return;
  BI.mark(i.getAttribute('src')); // remember it: next time the placeholder shows without a request
  const pv = i.closest('.pv');
  pv && !pv.classList.contains('ph') ? toPh(pv) : i.remove();
}, true);
document.addEventListener('load', e => {
  const i = e.target, pv = i.tagName === 'IMG' && i.closest('.pv:not(.ph)');
  if (pv && (i.naturalWidth < 80 || i.naturalHeight < 40)) toPh(pv);
}, true);

/* Mobile drawer: menu button opens; close button, backdrop tap, Esc, or picking a section closes. */
function nav(open) {
  document.body.classList.toggle('nav', open);
  $('#scrim').hidden = !open;
  $('#nav').setAttribute('aria-expanded', open);
  if (open) $('#navX').focus();
}
/* Sidebar resize (desktop): drag the edge, or focus it and use ← →. Double-click resets. Width is remembered. */
{
  const rz = $('#rz'), DEF = 264, MIN = 200;
  const max = () => Math.min(520, Math.round(innerWidth * 0.4));
  const cur = () => $('#side').getBoundingClientRect().width;
  const setW = (w, save) => {
    w = Math.round(Math.max(MIN, Math.min(max(), w)));
    document.documentElement.style.setProperty('--side', w + 'px');
    rz.setAttribute('aria-valuenow', w);
    if (save) LS.set('sw-side', w);
  };
  rz.setAttribute('aria-valuemin', MIN);
  rz.setAttribute('aria-valuemax', max());
  rz.setAttribute('aria-valuenow', Math.round(cur()));
  rz.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    e.preventDefault();
    rz.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
    const left = $('#side').getBoundingClientRect().left;
    const move = ev => setW(ev.clientX - left);
    const up = () => { rz.removeEventListener('pointermove', move); document.body.classList.remove('resizing'); setW(cur(), true); };
    rz.addEventListener('pointermove', move);
    rz.addEventListener('pointerup', up, { once: true });
    rz.addEventListener('pointercancel', up, { once: true });
  });
  rz.addEventListener('dblclick', () => { setW(DEF); try { localStorage.removeItem('sw-side'); } catch {} });
  rz.addEventListener('keydown', e => {
    const d = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
    if (d) { e.preventDefault(); setW(cur() + d, true); }
    else if (e.key === 'Home') { e.preventDefault(); setW(MIN, true); }
    else if (e.key === 'End') { e.preventDefault(); setW(max(), true); }
  });
  addEventListener('resize', () => { rz.setAttribute('aria-valuemax', max()); if (cur() > max()) setW(max()); });
}

$('#nav').onclick = () => nav(!document.body.classList.contains('nav'));
$('#navX').onclick = () => { nav(false); $('#nav').focus(); };
$('#scrim').onclick = () => nav(false);
matchMedia('(min-width: 821px)').addEventListener('change', e => e.matches && nav(false));

$('#sf').onsubmit = e => { e.preventDefault(); $('#q').blur(); search(true); };
$('#q').oninput = () => search(false);
document.querySelectorAll('.seg button').forEach(b => b.onclick = () => {
  st.view = b.dataset.v;
  if (st.view !== 'lib' && st.f === 'hid') { st.f = ''; render(); } // leaving the Library ends the hidden view
  document.querySelectorAll('.seg button').forEach(x => x.classList.toggle('on', x === b));
  $('#lib').hidden    = st.view !== 'lib';
  $('#ask').hidden    = st.view !== 'ask';
  $('#reels').hidden  = st.view !== 'reels';
  document.body.classList.toggle('asking', st.view === 'ask');
  document.body.classList.toggle('reeling', st.view === 'reels');
  if (st.view === 'ask' && matchMedia('(hover:hover)').matches) $('#aq').focus();
  $('#q').placeholder = st.view === 'reels' ? 'Search your reels' : 'Search your library';
  selUpdate(); // the action bar belongs to the view on screen
  if (st.view === 'reels') RV.search($('#q').value.trim());
  else if (st.q !== $('#q').value.trim()) search(false);
});
$('#af').onsubmit = e => { e.preventDefault(); const q = $('#aq').value.trim(); if (q) doAsk(q); };
$('#add').onclick = () => $('#dAdd').showModal();
$('#sy').onclick = () => doSync(true);
function themeLabel() {
  const next = globalThis.swTheme?.get() === 'dark' ? 'light' : 'dark';
  $('#th').title = `Switch to ${next} theme`;
  $('#th').setAttribute('aria-label', `Switch to ${next} theme`);
}
$('#th').onclick = () => { globalThis.swTheme?.toggle(); themeLabel(); };
themeLabel();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', themeLabel);
$('#se').onclick = openSettings;

$('#dEdit').onclose = async e => {
  if (e.target.returnValue !== 'ok') return;
  const f = $('#fEdit').elements, id = e.target.dataset.id;
  await edit(id, {
    t: clip(f.t.value, 120), d: clip(f.d.value, 260),
    tags: f.tags.value.split(',').map(x => clip(x, 24).toLowerCase()).filter(Boolean).slice(0, 8),
    sec: tc(clip(f.sec.value, 30)), top: tc(clip(f.top.value, 40)), pend: 0,
  });
  const url = normUrl(f.url.value);
  if (!url) toast('Address not changed: it is not a valid web address');
  else if (url !== S.bm[id]?.url) { await W.setUrl(id, url); toast('Address changed. The old one is kept under Address watch.'); }
  render();
};
$('#dAdd').onclose = async e => {
  if (e.target.returnValue !== 'ok') return;
  const u = $('#fAdd').elements.u.value;
  $('#fAdd').reset();
  const r = await busy('Saving', async () => saveUrl(u, await getCfg()));
  if (r?.reel) {
    document.querySelector('[data-v=reels]').click();
    return toast({ ok: 'Saved to Reels. Analysing…', dup: 'This reel is already saved', bad: 'Not a valid reel link' }[r.st] || 'Saved');
  }
  if (r) { toast({ ok: 'Saved', dup: 'Already saved', denied: 'Blocked: private or never-send site', bad: 'Not a valid web address' }[r.st]); render(); }
};
$('#dSet').onclose = async e => {
  if (e.target.returnValue !== 'ok') return;
  const f = form(), old = await getCfg();
  await saveCfg({ gh: f.gh.trim(), gem: f.gem.trim(), gen: f.gen.trim() || old.gen, deny: f.deny.trim(), ...(f.gh.trim() !== old.gh ? { gist: '' } : {}) });
  if (f.gh.trim() !== old.gh) await tx(async () => { S.etag = null; await persist(); });
  toast('Settings saved');
  doSync();
};
// Show/hide a key field.
$('#fSet').addEventListener('click', e => {
  const b = e.target.closest('[data-eye]');
  if (b) { const i = $('#fSet').elements[b.dataset.eye]; i.type = i.type === 'password' ? 'text' : 'password'; }
});
$('#fSet').addEventListener('input', e => {
  if (e.target.name === 'gh') badge('#sGh', e.target.value.trim() ? '' : 'no', e.target.value.trim() ? 'Not tested' : 'Missing');
  if (e.target.name === 'gem') badge('#sGem', e.target.value.trim() ? '' : 'no', e.target.value.trim() ? 'Not tested' : 'Missing');
});
// Tests report in plain words what's wrong and how to fix it.
$('#tGh').onclick = async () => {
  const tok = form().gh.trim();
  if (!tok) return badge('#sGh', 'no', 'Missing'), toast('Paste a GitHub token first');
  badge('#sGh', '', 'Testing…');
  try {
    const sc = await G.ping(tok);
    if (sc && !sc.includes('gist')) return badge('#sGh', 'er', 'No gist scope'), toast('This token is missing the gist scope. Make a new one with "gist" ticked.');
    badge('#sGh', 'ok', 'Works');
    toast(sc?.some(s => s === 'repo' || s.startsWith('admin') || s.startsWith('delete'))
      ? `Works, but it also has: ${sc.filter(s => s !== 'gist').join(', ')}. Safer: make a token with only "gist".`
      : 'GitHub token works');
  } catch (e) {
    badge('#sGh', 'er', 'Failed');
    toast(e.status === 401 ? 'GitHub rejected this token. It may be mistyped, expired, or deleted.' : `GitHub test failed: ${e.message}`);
  }
};
$('#tGem').onclick = async () => {
  const c = { ...(await getCfg()), gem: form().gem.trim(), gen: form().gen.trim() };
  if (!c.gem) return badge('#sGem', 'no', 'Missing'), toast('Paste a Gemini key first');
  badge('#sGem', '', 'Testing…');
  try {
    await embed(c, 'ping');
    await gen(c, 'Return {"ok":true}', { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] });
    badge('#sGem', 'ok', 'Works');
    toast('Gemini key works (text + embeddings)');
  } catch (e) {
    badge('#sGem', 'er', 'Failed');
    toast({ 400: 'Gemini rejected the key. Check it was copied in full.', 401: 'Gemini rejected the key.', 403: 'This key is not allowed to use the Gemini API. Create a new key in AI Studio.', 429: 'Key works, but the free limit is used up for now. Try again later.', 503: 'Key is fine; Gemini is busy right now. Try again in a minute.' }[e.status] || `Gemini test failed: ${e.message}`);
  }
};

$('#exp').onclick = async () => {
  await tx(() => 0);
  const blob = new Blob([JSON.stringify({ v: 1, bm: Object.values(S.bm), vec: S.vec })], { type: 'application/json' });
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `stashwise-${new Date().toISOString().slice(0, 10)}.json` });
  a.click();
  URL.revokeObjectURL(a.href);
};
$('#imp').onchange = e => busy('Importing', async () => {
  const j = JSON.parse(await e.target.files[0].text());
  if (!Array.isArray(j.bm)) throw new Error('Not a Stashwise export');
  await tx(async () => {
    const now = Date.now();
    for (const b of j.bm) if (b?.id && /^https?:\/\//.test(b.url || '') && !S.bm[b.id]) put({ ...b, u: now }, j.vec?.[b.id] && [now, j.vec[b.id][1]]);
    await persist();
  });
  await push().catch(() => {});
  render();
  toast('Imported');
});

/* Keyboard shortcuts */
const keys = s => s ? s.split('+').map(k => `<kbd>${esc(k)}</kbd>`).join(' + ') : '<span class="hint">not set</span>';
const rows = r => `<table class="kb">${r.map(([d, k]) => `<tr><td>${esc(d)}</td><td>${k}</td></tr>`).join('')}</table>`;
async function openKeys() {
  let h = '';
  if (X?.commands?.getAll) { // real bindings: the user may have changed them or the browser may have dropped a conflicting one
    const cmds = await X.commands.getAll();
    const g = n => cmds.find(c => c.name === n)?.shortcut;
    h += `<h3>Anywhere in the browser</h3>${rows([
      ['Save the current page', keys(g('save-page'))],
      ['Open Stashwise', keys(g('open-vault'))],
      ['Save page or link', 'Right-click → Save to Stashwise'],
      ['Save the current page', 'Click the toolbar icon'],
    ])}<p class="hint">To change these, open <code>${/firefox/i.test(navigator.userAgent) ? 'about:addons → ⚙ → Manage Extension Shortcuts' : 'chrome://extensions/shortcuts'}</code>.</p>`;
  }
  h += `<h3>On this page</h3>${rows([
    ['Focus search', keys('/')],
    ['Search by meaning', keys('Enter') + ' in search'],
    ['Ask AI', keys('A')],
    ['Save a URL', keys('N')],
    ['Show shortcuts', keys('?')],
    ['Close a dialog or the menu', keys('Esc')],
  ])}`;
  $('#kbBody').innerHTML = h;
  $('#dKb').showModal();
}
$('#kb').onclick = openKeys;
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && document.body.classList.contains('nav')) return nav(false);
  if (e.key === 'Escape' && document.body.classList.contains('selecting') && !document.querySelector('dialog[open]')) return selClear();
  if (e.ctrlKey || e.metaKey || e.altKey || document.querySelector('dialog[open]') || e.target.closest?.('input,textarea')) return;
  const go = { '/': () => { if (st.view !== 'reels') document.querySelector('[data-v=lib]').click(); $('#q').focus(); }, '?': openKeys,
    a: () => document.querySelector('[data-v=ask]').click(), n: () => $('#dAdd').showModal() }[e.key.toLowerCase()];
  if (go) { e.preventDefault(); go(); }
});

/* Re-organize */
let moves = [];
$('#re').onclick = async () => {
  $('#reBody').textContent = 'Looking for near-duplicate topics and misplaced sites…';
  $('#reGo').hidden = true;
  $('#reUndo').hidden = !(await get('undo'))?.length;
  $('#dRe').showModal();
  moves = await preview(await getCfg());
  $('#reBody').innerHTML = moves.length
    ? moves.map(m => `<div><b>${esc(clip(m.t, 60))}</b><br>${esc(m.from)} → ${esc(m.sec)} / ${esc(m.top)}</div>`).join('')
    : 'Everything is already well organized.';
  $('#reGo').hidden = !moves.length;
};
$('#reGo').onclick = async () => {
  await set({ undo: await applyMoves(moves) });
  $('#dRe').close(); render(); toast(`Moved ${moves.length} sites. Undo is available.`);
};
$('#reUndo').onclick = async () => {
  await applyMoves(await get('undo'));
  await set({ undo: [] });
  $('#dRe').close(); render(); toast('Undone');
};

/* ---------- start ---------- */
(async () => {
  await tx(() => 0);
  st.ptop = new Set(await get('ptop') || []);
  await BI.load();
  st.imgOk = X?.permissions ? await IM.canFetch() : null; // null = PWA (cannot read other sites)
  if (st.imgOk === null) $('#tImg').hidden = true;
  render();
  X?.storage?.onChanged?.addListener(ch => { if (ch.ver) tx(() => 0).then(render); });
  if (!X?.runtime?.id && location.protocol === 'https:' && 'serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  const c = await getCfg();
  const sh = new URLSearchParams(location.search);
  // Android Share sends ?url=…&title=…&text=…. Instagram usually puts only the link in `text`.
  const shUrl   = sh.get('url')   || '';
  const shTitle = sh.get('title') || '';
  const shText  = sh.get('text')  || '';
  const urls = [shUrl, shText, shTitle].join(' ').match(/https?:\/\/[^\s"'<>]+/g) || [];
  const shared = urls.find(isReel) || urls[0];
  // Caption: the longer of text/title, without links and without share boilerplate ("Check out this reel").
  const shCaption = (shText.length > shTitle.length ? shText : shTitle)
    .replace(/https?:\/\/[^\s"'<>]+/g, '')
    .replace(/^\s*(check out|watch|see)\b[^\n]{0,60}?\b(reel|post|video)\b[^\n]{0,40}?(on instagram)?[\s:!.-]*/i, '')
    .trim();
  RV.init(toast);
  if (shared) {
    history.replaceState(null, '', location.pathname);
    if (isReel(shared)) {
      const r = await RV.saveShared(shared, shCaption, c);
      document.querySelector('[data-v=reels]').click();
      toast({ ok: 'Saved to Reels. Analysing…', dup: 'This reel is already saved', bad: 'Not a valid reel link' }[r.st] || 'Saved');
    } else { $('#fAdd').elements.u.value = shared; $('#dAdd').showModal(); }
  } else if (!c.gh || !c.gem) openSettings();
  // Reels an older version 'analysed' from an error message get cleared; the extension then reads their captions.
  // Pending reels are analysed here too, not only by the extension's background: a phone share that was cut off
  // (the app was closed straight after sharing) carries on the next time the app is opened.
  repairReels().catch(() => 0).then(() => reelsTick()).then(() => X?.runtime?.id && readCaptions().then(n => n && reelsRefresh())).catch(() => {});
  // Reels saved as library links by older versions move to the Reels tab.
  moveReels(c).then(n => { if (n) { render(); if (st.view === 'reels') RV.render(); toast(`Moved ${n} Instagram ${n === 1 ? 'reel' : 'reels'} to the Reels tab`); } }).catch(() => {});
  doSync();
  setTimeout(updCheck, 1500); // after the first paint; one small request to the website
  setInterval(() => document.visibilityState === 'visible' && doSync(), 5 * 60e3);
  let last = Date.now();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState !== 'visible') return; reelsTick(); if (Date.now() - lastCheck > 6 * 3600e3) updCheck(); if (Date.now() - last > 60e3) { last = Date.now(); doSync(); } });
})();
