// The theme button: System follows the OS; Light and Dark override it. The choice is saved in
// entwine's settings (the app's port changes every launch, so browser storage would forget it).
const ORDER = ['system', 'light', 'dark'];
const NAMES = { system: 'System', light: 'Light', dark: 'Dark' };

/** The theme after `theme` in the cycle; anything unknown starts it at Light. */
export function nextTheme(theme) {
  const i = Math.max(0, ORDER.indexOf(theme)); // unknown counts as system
  return ORDER[(i + 1) % ORDER.length];
}

export function themeLabel(theme) {
  return `Theme: ${NAMES[theme] ?? NAMES.system}`;
}

/** Puts `theme` on the page: Light and Dark set data-theme on <html>; System removes it. */
export function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
  else delete root.dataset.theme;
}
