// Build info and update check. The deploy workflow writes app/build.json ({version, sha, date}) into both
// the web app and the extension zip, so an installed extension can compare its own build with the latest
// one on the website. The web app is always the latest (its service worker loads from the network first).
import { X } from '../core/util.js';

export const SITE = 'https://mayank-kushwaha.github.io/Stashwise/';
export const APP_URL = SITE + 'app/';
export const ZIP_URL = SITE + 'stashwise.zip';
export const isExt = !!X?.runtime?.id;

const json = async (u, ms = 8000) => {
  const r = await fetch(u, { cache: 'no-store', signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
};

let state = null;
/** {mine, latest, outdated, log}. mine = this copy's build (null on a local development copy). */
export async function check() {
  const manifest = X?.runtime?.getManifest?.();
  const [mine, latest, remoteLog, localLog] = await Promise.all([
    json('build.json').catch(() => null),
    isExt ? json(APP_URL + 'build.json').catch(() => null) : null,
    isExt ? json(APP_URL + 'changelog.json').catch(() => null) : null,
    json('changelog.json').catch(() => []),
  ]);
  const me = mine || { version: manifest?.version || localLog[0]?.version || '', sha: '', date: '' };
  // Newer = a different build published after this one. A development copy (no sha) is never "outdated".
  const outdated = !!(isExt && me.sha && latest?.sha && latest.sha !== me.sha && (!me.date || latest.date > me.date));
  state = { mine: me, latest: isExt ? latest : me, outdated, log: (outdated && remoteLog) || localLog || [] };
  return state;
}
export const last = () => state;

const fmt = d => d ? new Date(d.length === 10 ? d + 'T12:00' : d).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '';
/** "v1.2.0 · build 1a2b3c4 · 31 Dec 2026" */
export const label = b => b ? [b.version && 'v' + b.version, b.sha && 'build ' + b.sha.slice(0, 7), fmt(b.date)].filter(Boolean).join(' · ') : '';
export const day = fmt;
