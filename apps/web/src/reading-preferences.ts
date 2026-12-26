export const themes = ['Kami', 'Kami Dark', 'Light', 'Dark', 'Sepia'] as const;
export const widths = ['Narrow', 'Comfortable', 'Wide'] as const;
export type Preferences = { theme: typeof themes[number]; width: typeof widths[number]; size: number };
const key = 'snatch:reader';
const defaults: Preferences = { theme: 'Kami', width: 'Comfortable', size: 19 };

export function readPreferences(): Preferences {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    return {
      theme: themes.includes(saved?.theme) ? saved.theme : defaults.theme,
      width: widths.includes(saved?.width) ? saved.width : defaults.width,
      size: Number.isInteger(saved?.size) && saved.size >= 15 && saved.size <= 27 ? saved.size : defaults.size,
    };
  } catch { return defaults; }
}

export function savePreferences(value: Preferences) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Storage can be unavailable. */ }
}
