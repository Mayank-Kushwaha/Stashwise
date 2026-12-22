// Offline tests for the reels pipeline. Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';

const mem = {};
globalThis.chrome = { storage: { local: { get: async k => ({ [k]: mem[k] }), set: async o => Object.assign(mem, structuredClone(o)) } } };
let aiFail = 0;
const DEFAULT_AI = () => ({ title: 'Test', summary: 'A test reel.', points: [], category: 'random', entities: [], tags: ['test'], reminder_date: '' });
let aiReply = DEFAULT_AI;
const aiCalls = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url), body = init.body ? JSON.parse(init.body) : null;
  const ok = j => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => j });
  if (u.includes('api.github.com')) return ok({});
  if (u.includes('embedContent')) return ok({ embedding: { values: new Array(768).fill(0.1) } });
  if (u.includes('/interactions')) {
    if (aiFail) { aiFail--; return { ok: false, status: 429, headers: { get: () => null } }; }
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
