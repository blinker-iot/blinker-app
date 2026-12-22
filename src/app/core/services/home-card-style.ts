import { signal } from '@angular/core';

// The home is an app preference on this phone. Device themes are independent
// and remain scoped to their own account and logical device.
export type HomeCardStyle = 'modern' | 'classic';
const KEY = 'blinker:home-card-style:1';
function readStyle(): HomeCardStyle {
  try { return localStorage.getItem(KEY) === 'classic' ? 'classic' : 'modern'; }
  catch { return 'modern'; }
}

const selected = signal<HomeCardStyle>(readStyle());
export const homeCardStyle = selected.asReadonly();

export function saveHomeCardStyle(style: HomeCardStyle): boolean {
  if (style !== 'modern' && style !== 'classic') return false;
  selected.set(style);
  try {
    localStorage.setItem(KEY, style);
    return localStorage.getItem(KEY) === style;
  } catch { return false; }
}
