// Offline tests for the reels pipeline. Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';

const mem = {};
globalThis.chrome = { storage: { local: { get: async k => ({ [k]: mem[k] }), set: async o => Object.assign(mem, structuredClone(o)) } } };
let aiFail = 0;
const DEFAULT_AI = () => ({ title: 'Test', summary: 'A test reel.', points: [], category: 'random', entities: [], tags: ['test'], reminder_date: '' });
let aiReply = DEFAULT_AI;
const aiCalls = [];
let igPages = () => null;
let aiStatus = 0;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url), body = init.body ? JSON.parse(init.body) : null;
  const ok = j => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => j });
  if (u.includes('api.github.com')) return ok({});
  if (u.includes('instagram.com')) { const h = igPages(u); return { ok: h != null, status: h != null ? 200 : 404, url: u.replace('/share/reel/SHARE1', '/reel/REALID1'), text: async () => h || '' }; }
  if (u.includes('embedContent')) return ok({ embedding: { values: new Array(768).fill(0.1) } });
  if (u.includes('/interactions')) {
    if (aiFail) { aiFail--; return { ok: false, status: 429, headers: { get: () => null } }; }
    if (aiStatus) return { ok: false, status: aiStatus, headers: { get: () => null } };
    aiCalls.push(body);
    return ok({ steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(aiReply(body)) }] }] });
  }
  throw new Error('unexpected ' + u);
};

const R = await import('../core/reels.js');
const { saveCfg } = await import('../core/kv.js');
await saveCfg({ gem: 'key' });

test('isReel detects both /reel/ and /reels/ variants', () => {
  assert.ok(R.isReel('https://www.instagram.com/reels/ABC123/'));
  assert.ok(R.isReel('https://www.instagram.com/reel/ABC123/'));
  assert.ok(R.isReel('https://instagram.com/reels/DqkI3_CZStQB/'));
  assert.ok(!R.isReel('https://instagram.com/stories/user/123/'));
  assert.ok(!R.isReel('https://react.dev'));
});

const c = { gem: 'key', gen: 'gemini-3.5-flash-lite', emb: 'gemini-embedding-2', dim: 768, gh: '', gist: '' };
test('two different reels get distinct IDs and can both be saved', async () => {
  const urls = [
    { url: 'https://www.instagram.com/reels/DgmOnzkzUL1/', reelId: 'DgmOnzkzUL1', caption: 'First reel', thumb: '', by: 'user1' },
    { url: 'https://www.instagram.com/reels/DqkI3_CZStQB/', reelId: 'DqkI3_CZStQB', caption: 'Second reel', thumb: '', by: 'user2' },
  ];
  const c = { gem: 'key', gen: 'gemini-3.5-flash-lite', emb: 'gemini-embedding-2', dim: 768, gh: '', gist: '' };
  for (const raw of urls) {
    const r = await R.saveReel(raw, c);
    assert.equal(r.st, 'ok', `Expected ok for ${raw.url} but got ${r.st}`);
  }
  const map = await R.getReels();
  assert.equal(Object.keys(map).length, 2, 'both reels stored separately');
});

test('/reel/ and /reels/ pointing to the same ID are deduped', async () => {
  const c = { gem: 'key', gen: 'gemini-3.5-flash-lite', emb: 'gemini-embedding-2', dim: 768, gh: '', gist: '' };
  const r1 = await R.saveReel({ url: 'https://www.instagram.com/reel/UNIQUE99/', caption: 'x', thumb: '', by: '' }, c);
  assert.equal(r1.st, 'ok');
  const r2 = await R.saveReel({ url: 'https://www.instagram.com/reels/UNIQUE99/', caption: 'x', thumb: '', by: '' }, c);
  assert.equal(r2.st, 'dup', 'singular and plural variants of same reel should dedup');
});

test('saveReel marks pending and clears it after enrich', async () => {
  const c = { gem: 'key', gen: 'gemini-3.5-flash-lite', emb: 'gemini-embedding-2', dim: 768, gh: '', gist: '' };
  const r = await R.saveReel({ url: 'https://www.instagram.com/reels/NEWREEL1/', caption: 'AI test', thumb: '', by: '' }, c);
  assert.equal(r.st, 'ok');
  // enrichReel is called inside saveReel but runs after it returns; wait for it.
  await R.enrichReel(r.id, c).catch(() => {});
  const map = await R.getReels();
  assert.equal(map[r.id].pend, 0, 'pend should be 0 after enrichReel runs');
  assert.equal(map[r.id].category, 'random');
});

test('isReel accepts every Instagram reel/post link shape shared from the phone', () => {
  for (const u of [
    'https://www.instagram.com/reel/DRx1abcDEF/?igsh=MWQ1ZGUxMzBkMA==',
    'https://instagram.com/reel/DRx1abcDEF',
    'https://m.instagram.com/reel/DRx1abcDEF/',
    'https://www.instagram.com/share/reel/BAGq0bZr4n/',
    'https://www.instagram.com/share/BAGq0bZr4n',
    'https://www.instagram.com/p/DRx1abcDEF/?utm_source=ig_web_copy_link',
    'https://www.instagram.com/tv/DRx1abcDEF/',
    'https://instagr.am/reel/DRx1abcDEF/',
  ]) assert.ok(R.isReel(u), u);
  for (const u of ['https://www.instagram.com/someuser/', 'https://www.instagram.com/stories/user/123/', 'https://www.instagram.com/explore/', 'https://example.com/reel/ABCDEFG/'])
    assert.ok(!R.isReel(u), u);
});

test('reelUrl drops tracking params so the same reel dedupes', async () => {
  assert.equal(R.reelUrl('https://www.instagram.com/reel/DRx1abcDEF/?igsh=abc'), 'https://instagram.com/reels/DRx1abcDEF');
  assert.equal(R.reelUrl('https://www.instagram.com/share/reel/BAGq0bZr4n/'), 'https://instagram.com/share/reel/BAGq0bZr4n');
  const a = await R.saveReel('https://www.instagram.com/reel/DEDUPE001/?igsh=one', c);
  const b = await R.saveReel('https://m.instagram.com/reels/DEDUPE001/?igsh=two', c);
  assert.equal(a.st, 'ok');
  assert.equal(b.st, 'dup');
});

test('saveUrl (Add dialog, right-click link) sends reel links to Reels, not the library', async () => {
  const { saveUrl } = await import('../core/save.js');
  const { live } = await import('../core/store.js');
  const r = await saveUrl('https://www.instagram.com/reel/ROUTE0001/?igsh=x', c);
  assert.equal(r.reel, 1);
  assert.equal(r.st, 'ok');
  assert.ok((await R.getReels())[r.id], 'stored as a reel');
  assert.ok(!live().some(b => b.url.includes('ROUTE0001')), 'not stored as a bookmark');
});

test('rich analysis: detailed summary, key points, clean tags', async () => {
  aiReply = () => ({ title: 'Remove video backgrounds free with an AI tool', summary: 'Shows a free web tool that removes backgrounds from videos in one click, with a 3-step demo.', points: ['Upload a clip', 'Click remove', 'Download MP4'],
    category: 'websites', entities: [{ name: 'BgEraser', type: 'Website', url_hint: 'bgeraser.example', note: 'AI background remover' }], tags: ['#AI Tools', 'video editing', 'reel', 'viral', 'ai tools', 'tutorial'], reminder_date: '' });
  const r = await R.saveReel({ url: 'https://www.instagram.com/reel/RICH00001/', caption: 'This free AI tool removes video backgrounds in one click #ai #tools' }, c);
  await R.enrichReel(r.id, c).catch(() => {});
  const x = (await R.getReels())[r.id];
  aiReply = DEFAULT_AI;
  assert.equal(x.category, 'websites');
  assert.equal(x.points.length, 3);
  assert.deepEqual(x.tags, ['ai tools', 'video editing', 'tutorial'], 'no #, no junk tags, no duplicates');
  assert.equal(x.entities[0].type, 'website');
});

test('phone share with no caption: Gemini reads the URL; if it cannot, nothing is invented', async () => {
  aiCalls.length = 0;
  aiReply = b => b.tools ? { found: false } : DEFAULT_AI();
  const r = await R.saveReel({ url: 'https://www.instagram.com/reel/NOCAP0001/', caption: '' }, c);
  await R.enrichReel(r.id, c).catch(() => {});
  let x = (await R.getReels())[r.id];
  assert.ok(aiCalls.length >= 1 && aiCalls.every(b => b.tools), 'only URL-reading calls, no guess from an empty caption');
  assert.ok(aiCalls[0].input.includes('/embed/captioned/'), 'points Gemini at the public embed page');
  assert.equal(x.nocap, 1);
  assert.equal(x.pend, 0);
  assert.equal(x.summary, '');
  // The user pastes the caption: it is analysed properly.
  aiReply = DEFAULT_AI;
  const p = await R.saveReel({ url: x.url, caption: 'Top 5 free websites for learning to code in 2026' }, c);
  assert.equal(p.st, 'ok');
  await R.enrichReel(r.id, c).catch(() => {});
  x = (await R.getReels())[r.id];
  assert.equal(x.nocap, 0);
  assert.equal(x.summary, 'A test reel.');
});

test('searchReels finds reels by tag, title, entity and caption words', () => {
  const list = [
    { id: 1, ts: 1, title: 'Free coding websites', tags: ['coding', 'learning'], summary: '', caption: '', entities: [] },
    { id: 2, ts: 2, title: 'Pasta recipe', tags: ['recipe', 'food'], summary: 'Quick creamy pasta', caption: '', entities: [{ name: 'Barilla', note: '' }] },
  ];
  assert.deepEqual(R.searchReels(list, 'coding').map(r => r.id), [1]);
  assert.deepEqual(R.searchReels(list, 'barilla pasta').map(r => r.id), [2]);
  assert.deepEqual(R.searchReels(list, 'nothing-here'), []);
  assert.equal(R.searchReels(list, '').length, 2);
});

test('moveReels moves reels saved as library links into the Reels tab', async () => {
  const { moveReels } = await import('../core/save.js');
  const { tx, put, persist, live } = await import('../core/store.js');
  await tx(async () => { put({ id: 'oldbm1', url: 'https://instagram.com/reel/MOVED0001?igsh=x', t: 'Instagram', d: '', tags: [], sec: 'Social', top: 'Instagram', ts: 1, u: 1 }); await persist(); });
  const n = await moveReels(c);
  assert.equal(n, 1);
  assert.ok(!live().some(b => b.id === 'oldbm1'), 'bookmark removed from the library');
  assert.ok(Object.values(await R.getReels()).some(r => r.reelId === 'MOVED0001'), 'now a reel');
});

test('bulk move: cards go to an existing topic, undo puts them back, pending AI keeps the manual topic', async () => {
  const { moveTo, applyMoves, enrich } = await import('../core/save.js');
  const { tx, put, persist, S } = await import('../core/store.js');
  await tx(async () => {
    put({ id: 'bm-a', url: 'https://a.example', t: 'A', d: '', tags: [], sec: 'Wrong', top: 'Place', ts: 1, u: 1 });
    put({ id: 'bm-b', url: 'https://b.example', t: 'B', d: '', tags: [], sec: 'Wrong', top: 'Place', ts: 1, u: 1, pend: 1 });
    S.q['bm-b'] = { d: '@https://b.example', n: 0 };
    await persist();
  });
  const undo = await moveTo(['bm-a', 'bm-b'], 'Design', 'Fonts');
  assert.equal(undo.length, 2);
  assert.equal(S.bm['bm-a'].top, 'Fonts');
  assert.equal(S.bm['bm-b'].lk, 1, 'pending card is locked to the manual topic');
  aiReply = () => ({ t: 'B site', d: 'Desc.', tags: ['b'], sec: 'Other', top: 'Elsewhere', alt: 'X', c: 0.9 });
  await enrich('bm-b', c).catch(() => {});
  aiReply = DEFAULT_AI;
  assert.equal(S.bm['bm-b'].sec, 'Design', 'AI did not move it back');
  assert.equal(S.bm['bm-b'].lk, undefined);
  await applyMoves(undo);
  assert.equal(S.bm['bm-a'].sec, 'Wrong');
});

test('bulk delete and restore (undo)', async () => {
  const { removeMany, restore } = await import('../core/save.js');
  const { tx, put, persist, live } = await import('../core/store.js');
  await tx(async () => { put({ id: 'bm-d1', url: 'https://d1.example', t: 'D1', d: '', tags: [], sec: 'S', top: 'T', ts: 1, u: 1 }, [1, '1:AAAA']); await persist(); });
  const snap = await removeMany(['bm-d1', 'missing']);
  assert.equal(snap.length, 1);
  assert.ok(!live().some(b => b.id === 'bm-d1'));
  await restore(snap);
  assert.ok(live().some(b => b.id === 'bm-d1'));
});

test('reels: bulk category change with undo, bulk delete with restore', async () => {
  const a = await R.saveReel({ url: 'https://www.instagram.com/reel/BULK00001/', caption: 'first bulk reel caption text' }, c);
  const b = await R.saveReel({ url: 'https://www.instagram.com/reel/BULK00002/', caption: 'second bulk reel caption text' }, c);
  await R.enrichReel(a.id, c).catch(() => {}); await R.enrichReel(b.id, c).catch(() => {});
  const undo = await R.setCategory([a.id, b.id], 'jobs');
  let m = await R.getReels();
  assert.equal(m[a.id].category, 'jobs');
  await R.restoreCategories(undo);
  m = await R.getReels();
  assert.equal(m[a.id].category, 'random');
  assert.deepEqual(await R.setCategory([a.id], 'not-a-category'), []);
  const snap = await R.deleteMany([a.id, b.id]);
  m = await R.getReels();
  assert.ok(m[a.id].del && m[b.id].del);
  await R.restoreReels(snap);
  m = await R.getReels();
  assert.ok(!m[a.id].del && m[a.id].title);
});

test('an AI reply that only describes a fetch failure is not used as the reel description', async () => {
  assert.ok(R.looksFailed({ title: 'Instagram Reel Analysis', summary: 'Unable to fetch content from the provided Instagram URL due to access limitations.', tags: ['instagram', 'reel', 'unavailable'] }));
  assert.ok(R.looksFailed({ title: 'Reel', summary: 'I could not access this page.' }));
  assert.ok(!R.looksFailed({ title: 'Free AI tool to remove video backgrounds', summary: 'Shows a one-click web tool.', tags: ['ai tools'] }));
  aiReply = b => b.tools ? { found: true, title: 'Instagram Reel Analysis', summary: 'Unable to fetch content from the provided Instagram URL due to access limitations.', points: [], category: 'random', entities: [], tags: ['unavailable'] } : DEFAULT_AI();
  const r = await R.saveReel('https://www.instagram.com/reel/FAILMSG01/', c);
  await R.enrichReel(r.id, c).catch(() => {});
  aiReply = DEFAULT_AI;
  const x = (await R.getReels())[r.id];
  assert.equal(x.nocap, 1);
  assert.equal(x.summary, '');
});

test('repairReels clears reels an older version analysed from an error message', async () => {
  const { set } = await import('../core/kv.js');
  const m = await R.getReels();
  m.oldbad = { id: 'oldbad', url: 'https://instagram.com/reels/OLDBAD001', reelId: 'OLDBAD001', caption: '', ts: 1, u: 1, pend: 0, category: 'random', title: 'Instagram Reel Analysis', summary: 'Unable to fetch content from the provided Instagram URL due to access limitations.', tags: ['instagram', 'reel', 'unavailable'], entities: [] };
  await set({ reels: m });
  assert.equal(await R.repairReels(), 1);
  const x = (await R.getReels()).oldbad;
  assert.equal(x.nocap, 1);
  assert.deepEqual(x.tags, []);
  assert.equal(await R.repairReels(), 0, 'idempotent');
});

test('caption parsers: Instagram preview tags and the embed page', async () => {
  const RR = await import('../core/reelread.js');
  assert.deepEqual(RR.fromPreview('1,204 likes, 33 comments - techjobs.in on December 1, 2026: "Software engineer intern, ₹60,000 stipend. Apply by Jan 10 #jobs". '),
    { caption: 'Software engineer intern, ₹60,000 stipend. Apply by Jan 10 #jobs', by: 'techjobs.in' });
  assert.equal(RR.fromPreview('creator on Instagram: "Five free AI tools for video editing"').by, 'creator');
  assert.equal(RR.fromPreview('Instagram'), null);
  const e = RR.fromEmbed('<div class="Caption"><a class="CaptionUsername" href="/x">chef.a</a><br/>Creamy garlic pasta in 10 minutes &amp; 5 ingredients<div class="CaptionComments">12 comments</div></div>');
  assert.deepEqual(e, { caption: 'Creamy garlic pasta in 10 minutes & 5 ingredients', by: 'chef.a' });
});

test('readCaptions (extension): resolves a share link, reads the caption, and re-analyses the reel', async () => {
  const RR = await import('../core/reelread.js');
  globalThis.chrome.permissions = { contains: async () => true };
  igPages = u => u.includes('/reel/REALID1/embed/') ? '<div class="Caption"><a class="CaptionUsername">jobs.daily</a> Software engineer internship with a 60,000 stipend, apply now</div>'
    : u.includes('/share/reel/SHARE1') ? '<html><meta property="og:image" content="https://cdn.example/t.jpg"></html>' : null;
  const r = await R.saveReel('https://www.instagram.com/share/reel/SHARE1/', c);
  await R.enrichReel(r.id, c).catch(() => {});
  aiReply = b => b.tools ? { found: false } : { ...DEFAULT_AI(), title: 'Software engineer internship', category: 'jobs' };
  // the no-caption analysis already ran with the default reply; force the "needs caption" state
  const { set } = await import('../core/kv.js'); const m = await R.getReels(); Object.assign(m[r.id], { nocap: 1, pend: 0, caption: '' }); await set({ reels: m });
  const n = await RR.readCaptions({ ids: [r.id] });
  assert.equal(n, 1);
  await R.enrichReel(r.id, c).catch(() => {});
  aiReply = DEFAULT_AI;
  const x = (await R.getReels())[r.id];
  assert.match(x.caption, /internship/);
  assert.equal(x.by, 'jobs.daily');
  assert.equal(x.thumb, 'https://cdn.example/t.jpg');
  assert.equal(x.nocap, 0);
  assert.equal(x.category, 'jobs');
  delete globalThis.chrome.permissions; igPages = () => null;
});

test('failure detection ignores ordinary summaries that happen to use similar words', () => {
  assert.ok(!R.looksFailed({ title: 'Flight deals', summary: 'Shows travel deals you cannot find on regular booking sites.' }));
  assert.ok(!R.looksFailed({ title: 'Privacy VPN', summary: 'An app that helps bypass access restrictions on public Wi-Fi.' }));
  assert.ok(R.looksFailed({ title: 'Reel', summary: 'The content is not available due to privacy restrictions.' }));
  assert.ok(R.looksFailed({ title: 'Analysis', summary: "I couldn't access the Instagram page to read it." }));
});

test('caption readers: apostrophes in preview tags, and the JSON format of newer embed pages', async () => {
  const RR = await import('../core/reelread.js');
  const html = `<meta property="og:description" content="20 likes, 2 comments - chef.a on May 1, 2026: &quot;Don't skip the garlic, it's the whole dish&quot;">`;
  const igOld = igPages;
  globalThis.chrome.permissions = { contains: async () => true };
  igPages = u => u.includes('/reel/APOS00001') && !u.includes('embed') ? html : null;
  const r = await R.saveReel('https://www.instagram.com/reel/APOS00001/', c);
  await R.enrichReel(r.id, c).catch(() => {});
  // The analysis itself now reads the caption from Instagram before asking Gemini.
  assert.equal((await R.getReels())[r.id].caption, "Don't skip the garlic, it's the whole dish");
  const { set } = await import('../core/kv.js'); const m = await R.getReels(); Object.assign(m[r.id], { nocap: 1, pend: 0, caption: '' }); await set({ reels: m });
  assert.equal(await RR.readCaptions({ ids: [r.id] }), 1);
  await R.enrichReel(r.id, c).catch(() => {});
  assert.equal((await R.getReels())[r.id].caption, "Don't skip the garlic, it's the whole dish");
  delete globalThis.chrome.permissions; igPages = igOld;
  const js = 'window.x = "{\\"owner\\":{\\"id\\":\\"1\\",\\"username\\":\\"tool.finds\\"},\\"edge_media_to_caption\\":{\\"edges\\":[{\\"node\\":{\\"text\\":\\"5 free AI tools \\\\u2014 save this\\\\nfor later\\"}}]}}"';
  assert.deepEqual(RR.fromEmbed(js), { caption: '5 free AI tools — save this\nfor later', by: 'tool.finds' });
});

test('a reel left "Analysing…" (app closed mid-analysis) is picked up again by retryReels', async () => {
  const { set } = await import('../core/kv.js');
  const m = await R.getReels();
  m.stuck1 = { id: 'stuck1', url: 'https://instagram.com/reels/STUCK0001', reelId: 'STUCK0001', caption: 'Ten free websites for learning design, with links in bio', ts: Date.now() - 600e3, u: 1, pend: 1, ana: Date.now() - 600e3, tries: 1, category: 'random', title: 'Instagram reel', tags: [], entities: [] };
  await set({ reels: m });
  assert.ok(R.pendState(m.stuck1), 'shows "taking longer" with a Retry button');
  await R.retryReels();
  const x = (await R.getReels()).stuck1;
  assert.equal(x.pend, 0);
  assert.equal(x.title, 'Test');
  assert.equal(x.tries, 0);
});

test('Gemini errors are shown on the card; key problems stay queued, other errors stop after 4 tries', async () => {
  const { set } = await import('../core/kv.js');
  const mk = id => ({ id, url: `https://instagram.com/reels/${id}`, reelId: id, caption: 'A real caption about cooking pasta at home quickly', ts: Date.now(), u: 1, pend: 1, category: 'random', title: 'Instagram reel', tags: [], entities: [] });
  const m = await R.getReels(); m.KEYERR001 = mk('KEYERR001'); m.SRVERR001 = mk('SRVERR001'); await set({ reels: m });
  aiStatus = 401;
  await R.enrichReel('KEYERR001', c, true).catch(() => {});
  let x = (await R.getReels()).KEYERR001;
  assert.equal(x.pend, 1, 'still queued');
  assert.match(R.pendState(x), /key/i);
  aiStatus = 400;
  for (let i = 0; i < 4; i++) await R.enrichReel('SRVERR001', c, true).catch(() => {});
  x = (await R.getReels()).SRVERR001;
  assert.equal(x.pend, 0, 'gave up after 4 tries');
  assert.match(x.err, /Gemini 400/);
  aiStatus = 0;
  assert.equal(await R.reanalyse('SRVERR001'), true, 'Retry works once Gemini answers');
  x = (await R.getReels()).SRVERR001;
  assert.equal(x.err, undefined);
  assert.equal(x.title, 'Test');
  await R.reanalyse('KEYERR001');
});

test('a second analysis of the same reel in the same page joins the first (one Gemini call)', async () => {
  const r = await R.saveReel({ url: 'https://www.instagram.com/reel/JOIN00001/', caption: 'How to make cold brew coffee at home in three steps' }, c);
  aiCalls.length = 0;
  const [a, b] = await Promise.all([R.enrichReel(r.id, c), R.enrichReel(r.id, c)]);
  assert.equal(a, b);
  assert.ok(aiCalls.length <= 1);
});
