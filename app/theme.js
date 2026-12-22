// Theme: follow the device's light/dark setting until the user picks one with the toggle; then remember it
// (per device). Loaded as a classic script in <head> so the right theme paints before the page shows.
(() => {
  const KEY = 'sw-theme', root = document.documentElement, mq = matchMedia('(prefers-color-scheme: dark)');
  const saved = () => { try { return localStorage.getItem(KEY); } catch { return null; } };
  const apply = () => {
    const t = saved() === 'dark' || saved() === 'light' ? saved() : mq.matches ? 'dark' : 'light';
    root.dataset.theme = t;
    const m = document.querySelector('meta[name=theme-color]');
    if (m) m.content = t === 'dark' ? '#16171d' : '#f4f5f8';
  };
  apply();
  // Saved sidebar width (desktop), applied before first paint so the layout doesn't jump.
  try { const w = +localStorage.getItem('sw-side'); if (w >= 200 && w <= 520) root.style.setProperty('--side', w + 'px'); } catch {}
  mq.addEventListener('change', apply); // only changes the page while no choice is saved
  addEventListener('storage', e => e.key === KEY && apply()); // another tab toggled
  globalThis.swTheme = {
    get: () => root.dataset.theme,
    toggle() {
      const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(KEY, next); } catch {}
      root.classList.add('theming');
      apply();
      setTimeout(() => root.classList.remove('theming'), 260);
      return next;
    },
  };
})();
