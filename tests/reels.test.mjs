// Offline tests for the reels pipeline. Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';

const mem = {};
globalThis.chrome = { storage: { local: { get: async k => ({ [k]: mem[k] }), set: async o => Object.assign(mem, structuredClone(o)) } } };
let aiFail = 0;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url), body = init.body ? JSON.parse(init.body) : null;
  const ok = j => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => j });
  if (u.includes('api.github.com')) return ok({});
  if (u.includes('embedContent')) return ok({ embedding: { values: new Array(768).fill(0.1) } });
  if (u.includes('/interactions')) {
    if (aiFail) { aiFail--; return { ok: false, status: 429, headers: { get: () => null } }; }
    return ok({ steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify({ title: 'Test', summary: 'A test reel.', category: 'random', entities: [], tags: ['test'], reminder_date: '' }) }] }] });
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
