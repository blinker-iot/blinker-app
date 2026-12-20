import { styleList } from '../layouter2/widgets/config';

type Size = { cols: number; rows: number };

// The new text widget has four one-line variants. Keep the old indices so a
// round trip through the editor does not reinterpret a stored layout.
const original: Record<string, Size[]> = {
  ...styleList,
  tex: [
    { cols: 2, rows: 1 }, { cols: 4, rows: 1 }, { cols: 2, rows: 2 }, { cols: 4, rows: 2 },
    { cols: 2, rows: 2 }, { cols: 8, rows: 1 }, { cols: 8, rows: 2 },
  ],
  deb: [{ cols: 8, rows: 3 }, { cols: 8, rows: 4 }],
  cha: [{ cols: 8, rows: 3 }, { cols: 8, rows: 4 }],
  tim: [{ cols: 2, rows: 2 }, { cols: 1, rows: 1 }],
};

export function originalStyles(type: string): Size[] {
  return Object.prototype.hasOwnProperty.call(original, type) ? original[type] : [];
}
