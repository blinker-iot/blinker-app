import type { Cell } from './original-board';

function overlap(a: Cell['grid'], b: Cell['grid']): boolean {
  return a.x < b.x + b.cols && a.x + a.cols > b.x
    && a.y < b.y + b.rows && a.y + a.rows > b.y;
}

// Gridster auto-positions colliding items even in read-only mode. Keep the
// three saved layers intact and split each into temporary drawing levels.
// Within a layer the later widget must be above every earlier one it overlaps.
export function renderLayers(cells: readonly Cell[]): { layers: number[]; max: number } {
  const groups: number[][] = [[], [], []];
  cells.forEach(({ grid }, index) => {
    const layer = grid.layerIndex;
    groups[layer === 0 || layer === 2 ? layer : 1].push(index);
  });
  const layers = new Array<number>(cells.length);
  let base = 0;
  for (const group of groups) {
    let top = base;
    for (let i = 0; i < group.length; i++) {
      const index = group[i];
      let level = base;
      for (let j = 0; j < i; j++) {
        const previous = group[j];
        if (layers[previous] >= level && overlap(cells[previous].grid, cells[index].grid)) {
          level = layers[previous] + 1;
        }
      }
      layers[index] = level;
      top = Math.max(top, level);
    }
    base = top + 1;
  }
  return { layers, max: base - 1 };
}
