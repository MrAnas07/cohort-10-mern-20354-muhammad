// Theme preference: 'light' | 'dark' stored under `theme` in localStorage,
// with no stored value meaning "follow the system". resolveTheme() picks the
// effective theme, applyTheme() writes it to <html data-theme>, which the
// [data-theme='dark'] block in tokens.css keys off. index.html runs the same
// resolution once before first paint so there is no light flash on reload.

const STORAGE_KEY = 'theme';

export function readStoredTheme() {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    return value === 'light' || value === 'dark' ? value : null;
  } catch {
    // Storage blocked (private mode): behave as if nothing is stored.
    return null;
  }
}

export function storeTheme(theme) {
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // The choice still applies for this session; persistence is best-effort.
  }
}

export function systemTheme() {
  if (typeof window.matchMedia !== 'function') return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function resolveTheme(stored) {
  return stored === 'light' || stored === 'dark' ? stored : systemTheme();
}

export function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
}

// The header toggle: flip the effective theme and remember the explicit pick.
export function toggleTheme(current) {
  const next = current === 'dark' ? 'light' : 'dark';
  storeTheme(next);
  applyTheme(next);
  return next;
}
