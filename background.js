// Background (Chrome service worker / Firefox event page). Handles icon click, shortcuts, menus, periodic sync.
import { X } from './core/util.js';
import { getCfg } from './core/kv.js';
import { extractPage } from './extractor.js';
import { savePage, saveUrl, retry, moveReels } from './core/save.js';
import { sync } from './core/store.js';
import { backfill } from './core/images.js';
import { nightly } from './core/watch.js';
import { extractReel, saveReel, retryReels, isReel } from './core/reels.js';
import { readCaptions } from './core/reelread.js';

const mark = (tabId, text, color) => {
  if (tabId == null) return;
  X.action.setBadgeText({ tabId, text });
  X.action.setBadgeBackgroundColor({ tabId, color });
  if (text !== '…') setTimeout(() => X.action.setBadgeText({ tabId, text: '' }), 3000);
};
const RES = { ok: ['✓', '#16a34a'], dup: ['=', '#2563eb'], denied: ['✕', '#dc2626'], bad: ['✕', '#dc2626'] };

async function saveTab(tab) {
  if (!tab?.id) return;
  if (tab.incognito) return mark(tab.id, '✕', '#dc2626');
  mark(tab.id, '…', '#6366f1');
  try {
    // Both /reel/ and /reels/ appear in the wild; normalise to /reels/ before checking.
    const url = (tab.url || (await X.tabs.get(tab.id).catch(() => ({}))).url || '').replace(/\/reel\//, '/reels/');
    const cfg = await getCfg();
    if (isReel(url)) {
      const [{ result }] = await X.scripting.executeScript({ target: { tabId: tab.id }, func: extractReel, world: 'MAIN' });
      // extractReel returns a Promise; MV3 scripting resolves it automatically.
      const data = result || {};
      const r = await saveReel(data, cfg);
      mark(tab.id, ...(RES[r.st] || ['!', '#dc2626']));
      alive(() => retryReels()).catch(() => {}); // keep the worker up until the analysis is stored
    } else {
      const [{ result }] = await X.scripting.executeScript({ target: { tabId: tab.id }, func: extractPage });
      const r = await savePage(result, cfg);
      mark(tab.id, ...RES[r.st]);
    }
  } catch { mark(tab.id, '!', '#dc2626'); }
}

const activeTab = async () => (await X.tabs.query({ active: true, currentWindow: true }))[0];

X.action.onClicked.addListener(saveTab);

X.commands.onCommand.addListener(async (cmd, tab) => {
  if (cmd === 'open-vault') return X.runtime.openOptionsPage();
  if (cmd === 'save-page') saveTab(tab || await activeTab());
});

X.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'open') return X.runtime.openOptionsPage();
  if (info.menuItemId === 'page') return saveTab(tab);
  if (info.menuItemId === 'reel') return saveTab(tab);
  if (info.menuItemId === 'link') {
    const r = await saveUrl(info.linkUrl, await getCfg()).catch(() => ({ st: 'bad' }));
    mark(tab?.id, ...(RES[r.st] || RES.bad));
  }
});

/** Register menus. Called at install and at every startup so a reload picks them up too. */
async function registerMenus() {
  await X.contextMenus.removeAll();
  X.contextMenus.create({ id: 'page', title: 'Save page to Stashwise',  contexts: ['page'] });
  X.contextMenus.create({ id: 'reel', title: 'Save reel to Stashwise',  contexts: ['page'] });
  X.contextMenus.create({ id: 'link', title: 'Save link to Stashwise',  contexts: ['link'] });
  X.contextMenus.create({ id: 'open', title: 'Open Stashwise',          contexts: ['action'] });
}

X.runtime.onInstalled.addListener(async d => {
  await registerMenus();
  X.alarms.create('sync', { periodInMinutes: 5 });
  if (d.reason === 'install') X.runtime.openOptionsPage();
});

// onStartup fires when the browser starts or a service worker restarts; onInstalled does NOT fire on a simple
// extension reload in the browser's extensions page, so we also run registerMenus on every startup.
X.runtime.onStartup.addListener(registerMenus);

// A simple extension reload (Ctrl+R on the extensions page) restarts the service worker without firing
// onInstalled or onStartup.  Listening for onMessage from the page would work, but isn't needed here.
// Instead we eagerly register on the first alarm tick as a safety net.
let menusRegistered = false;
X.alarms.onAlarm.addListener(async a => {
  if (!menusRegistered) { await registerMenus(); menusRegistered = true; }
  if (a.name !== 'sync') return;
  await alive(async () => {
    await sync().catch(() => {});
    await moveReels(await getCfg()).catch(() => {});
    // Reels first: they are what the user is waiting on after sharing from the phone.
    await retryReels().catch(() => {});
    await readCaptions().catch(() => {}); // reels shared from the phone with only a link
    await retry().catch(() => {});
    await backfill().catch(() => {});
    await nightly().catch(() => {});
  });
});

// Chrome stops an idle extension service worker after about 30 s, even in the middle of a fetch, so a
// slow Gemini call never finished and its reel stayed "Analysing…". Calling any extension API resets
// that timer, so tick one every 20 s while background work runs.
async function alive(f) {
  const t = setInterval(() => X.runtime.getPlatformInfo().catch(() => {}), 20e3);
  try { return await f(); } finally { clearInterval(t); }
}
