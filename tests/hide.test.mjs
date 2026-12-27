// Hidden cards: kept saved and synced, but excluded from every normal view, search, Ask AI and Re-organize.
import test from 'node:test';
import assert from 'node:assert/strict';

const mem = {};
globalThis.chrome = { storage: { local: { get: async k => ({ [k]: mem[k] }), set: async o => Object.assign(mem, structuredClone(o)) } } };
const gist = { files: {} };
// Query vectors point at "pdf"; every document vector is the same, so ranking can't hide a bug.
const vec = Array.from({ length: 8 }, (_, i) => (i === 0 ? 1 : 0.01));
globalThis.fetch = async (url, init = {}) => {
  const u = String(url), body = init.body ? JSON.parse(init.body) : null;
  const ok = j => ({ ok: true, status: 200, headers: { get: () => 'W/"1"' }, json: async () => j, text: async () => '' });
  if (u.includes('api.github.com')) {
    if (init.method === 'POST') return ok({ id: 'g1' });
    if (init.method === 'PATCH') { for (const [n, f] of Object.entries(body.files)) gist.files[n] = { content: f.content }; return ok({}); }
    if (u.includes('?per_page')) return ok([{ id: 'g1', description: 'AI Bookmark Vault data', created_at: '2026-01-01' }]);
    return ok({ files: gist.files });
  }
  if (u.includes('embedContent')) return ok({ embedding: { values: vec } });
  throw new Error('unexpected fetch ' + u);
};

const { S, tx, put, persist, live, vis, hidden, sync } = await import('../core/store.js');
const { hide, semantic, preview } = await import('../core/save.js');
const { index } = await import('../core/topics.js');
const { enc } = await import('../core/vec.js');
const { saveCfg } = await import('../core/kv.js');
await saveCfg({ gh: 'tok', gem: 'key', dim: 8 });

const rec = (id, top) => ({ id, url: `https://${id}.example`, t: id, d: '', tags: [], sec: 'Tools', top, ts: 1, u: 1 });
const seed = () => tx(async () => {
  const now = Date.now();
  for (const [id, top] of [['a', 'PDF'], ['b', 'PDF'], ['c', 'Notes']]) put(rec(id, top), [now, enc(vec)]);
  await persist();
});

test('hide removes a card from vis() and index(), but keeps it live and saved', async () => {
  await seed();
  assert.equal(vis().length, 3);
  await hide('b', true);
  assert.deepEqual(vis().map(b => b.id).sort(), ['a', 'c']);
  assert.deepEqual(hidden().map(b => b.id), ['b']);
  assert.equal(live().length, 3, 'still saved (counts for dedupe and sync)');
  assert.equal(index(vis()).t['tools|pdf'].ids.length, 1, 'topic count excludes the hidden card');
});

test('hidden cards never appear in semantic search or Ask AI retrieval', async () => {
  const hits = (await semantic({ gem: 'key', emb: 'gemini-embedding-2', dim: 8 }, 'pdf tools', 10)).map(h => h[0]);
  assert.ok(hits.includes('a') && hits.includes('c'));
  assert.ok(!hits.includes('b'), 'hidden card leaked into search results');
});

test('Re-organize previews never name a hidden card', async () => {
  // Make the hidden card an obvious outlier so it would be proposed if it were visible.
  await tx(async () => { put({ ...S.bm.b, top: 'Zzz' }); put({ ...S.bm.a, top: 'Zzz2' }); await persist(); });
  const moves = await preview({ fit: 0.5, merge: 0.8 });
  assert.ok(!moves.some(m => m.id === 'b'), 'hidden card appeared in the re-organize preview');
});

test('hide syncs through the gist as a newer record and unhide restores it', async () => {
  const mine = JSON.parse(gist.files[`bm-${S.dev}.json`].content);
  assert.ok(mine.find(x => x.id === 'b').hid > 0, 'hid flag uploaded');
  await hide('b', false);
  assert.equal(hidden().length, 0);
  assert.equal(vis().length, 3);
  assert.equal(S.bm.b.hid, 0);
  await sync(); // merge keeps the newest record (the unhide)
  assert.equal(S.bm.b.hid, 0);
});

test('hiding keeps queued AI analysis and does not touch other fields', async () => {
  await tx(async () => { S.q.c = { d: 'x', n: 0 }; await persist(); });
  const before = { ...S.bm.c };
  await hide('c', true);
  assert.ok(S.q.c, 'AI queue entry kept');
  assert.equal(S.bm.c.t, before.t);
  assert.equal(S.bm.c.top, before.top);
  await hide('c', false);
});
