// Local state + Gist sync. Each device writes its own files (bm/vec/rl-<dev>.json).
import { get, set, getCfg, saveCfg } from './kv.js';
import * as G from './gist.js';
import { merge } from './merge.js';

// ---- Reel sync helpers -------------------------------------------------------
// Reels use a simple "newest u wins" merge with del=1 tombstones, same pattern as bookmarks.
async function getReelsLocal() { return await get('reels') || {}; }
async function setReelsLocal(m) { await set({ reels: m }); }

function mergeReels(incoming, local) {
  const out = { ...local };
  for (const r of incoming) {
    if (!out[r.id] || r.u > out[r.id].u) out[r.id] = r;
  }
  return out;
}

export const S = { bm: {}, vec: {}, q: {}, mine: { bm: {}, vec: {}, dirty: null }, etag: null, ver: null, dev: null };
export const live = () => Object.values(S.bm).filter(b => !b.del);
/** What every normal view shows: live bookmarks minus the ones the user hid. */
export const vis = () => Object.values(S.bm).filter(b => !b.del && !b.hid);
export const hidden = () => Object.values(S.bm).filter(b => !b.del && b.hid);
const model = c => `${c.emb}:${c.dim}`;

/** Reload from storage only if another context (background/dashboard) changed it. */
export async function refresh() {
  const v = await get('ver');
  if (S.dev && v === S.ver) return;
  S.dev ??= (await get('dev')) || await (async () => { const d = crypto.randomUUID().slice(0, 8); await set({ dev: d }); return d; })();
  const c = await get('cache');
  if (c) Object.assign(S, c);
  S.ver = v;
}

export async function persist() {
  S.ver = crypto.randomUUID();
  await set({ cache: { bm: S.bm, vec: S.vec, q: S.q, mine: S.mine, etag: S.etag }, ver: S.ver });
}

// Serialize mutations within one context.
let lock = Promise.resolve();
export const tx = f => {
  const r = lock.then(refresh).then(f);
  lock = r.catch(() => {});
  return r;
};

export async function markReelsDirty() {
  // Called by reels.js after saving/deleting a reel so the next push() uploads rl-<dev>.json.
  if (S.mine.dirty) S.mine.dirty.rl = 1;
  else S.mine.dirty = { bm: 0, vec: 0, rl: 1 };
  await persist();
}
export const setReelsDirty = () => tx(async () => {
  if (S.mine.dirty) S.mine.dirty.rl = 1;
  else S.mine.dirty = { bm: 0, vec: 0, rl: 1 };
  await persist();
});
export function put(rec, v) {
  S.bm[rec.id] = S.mine.bm[rec.id] = rec;
  if (rec.del) { delete S.vec[rec.id]; delete S.mine.vec[rec.id]; }
  else if (v) S.vec[rec.id] = S.mine.vec[rec.id] = v;
  S.mine.dirty = { bm: 1, vec: (S.mine.dirty?.vec || v) ? 1 : 0, rl: S.mine.dirty?.rl ? 1 : 0 }; // keep a pending reel upload
}

async function ensureGist(c) {
  if (c.gist) return c.gist;
  let id = await G.find(c.gh);
  if (!id) {
    id = await G.create(c.gh);
    const first = await G.find(c.gh); // two devices may race on first run: keep the oldest
    if (first && first !== id) { await G.remove(c.gh, id).catch(() => {}); id = first; }
  }
  await saveCfg({ gist: id });
  c.gist = id;
  return id;
}

export async function push() {
  return tx(async () => {
    const c = await getCfg(), d = S.mine.dirty;
    if (!c.gh || !d) return false;
    const id = await ensureGist(c), files = {};
    if (d.bm) files[`bm-${S.dev}.json`] = { content: JSON.stringify(Object.values(S.mine.bm)) };
    if (d.vec) files[`vec-${S.dev}.json`] = { content: JSON.stringify({ m: model(c), v: S.mine.vec }) };
    // Always upload the reel file when dirty flag is set; reels use their own kv key not S.mine.
    if (d.rl) {
      const reels = await getReelsLocal();
      files[`rl-${S.dev}.json`] = { content: JSON.stringify(Object.values(reels)) };
    }
    if (!Object.keys(files).length) { S.mine.dirty = null; await persist(); return false; }
    await G.patch(c.gh, id, files);
    S.mine.dirty = null;
    await persist();
    return true;
  });
}

/** Pull all device files, merge, then upload anything still pending. Returns {changed}. */
export async function sync() {
  const out = await tx(async () => {
    const c = await getCfg();
    if (!c.gh) return { off: true };
    const id = await ensureGist(c);
    const r = await G.get(c.gh, id, S.etag);
    if (r.notModified) return { changed: false };
    const bms = [], vfs = [], rls = [];
    for (const [n, f] of Object.entries(r.data.files)) {
      if (!/^(bm|vec|rl)-[\w-]+\.json$/.test(n)) continue;
      try {
        const j = JSON.parse(f.truncated ? await G.raw(f.raw_url) : f.content);
        if (n.startsWith('bm')) bms.push(...j);
        else if (n.startsWith('vec')) vfs.push(j);
        else if (n.startsWith('rl')) rls.push(...j);
      } catch { /* skip a corrupt file */ }
    }
    if (rls.length) {
      const local = await getReelsLocal();
      const merged = mergeReels(rls, local);
      await setReelsLocal(merged);
    }
    const m = merge([...bms, ...Object.values(S.mine.bm)], [...vfs, { m: model(c), v: S.mine.vec }], model(c));
    S.bm = m.bm; S.vec = m.vec; S.etag = r.etag;
    await persist();
    return { changed: true };
  });
  if (!out.off) await push();
  return out;
}
