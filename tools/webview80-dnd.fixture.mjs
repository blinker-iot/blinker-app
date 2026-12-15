// Synthetic view only. Actual Angular directives and actual dnd-kit classes
// own activation, shape, collision and drag state; no replacement DnD engine.
import '@angular/compiler';
import { createEnvironmentInjector, runInInjectionContext, ElementRef } from '@angular/core';
import { PanelSortableDirective, PanelSortItemDirective } from '../src/app/sections/device/panel-editor/panel-sortable.directive';
import { Sortable, PointerSensor } from 'src/compat/panel-dnd';

const grid = new PanelSortableDirective();
grid.sortInline = true;
const container = document.querySelector('.panel');
let order = ['one', 'two', 'three'], origin = [...order];
const elements = new Map(), items = new Map(), injectors = [];
const state = { ready: false, starts: 0, moves: [], finishes: [], taps: [], collisions: 0, measures: [], blocked: [] };
container.addEventListener('paneldndcompatblocked', event => state.blocked.push(event.detail));
for (const [index, id] of order.entries()) {
  const element = document.createElement('div');
  element.className = 'cell'; element.dataset.id = id;
  element.innerHTML = `<div class="card">Readonly ${id}</div><div class="overlay" aria-hidden="true"></div>`;
  container.append(element); elements.set(id, element);
  const injector = createEnvironmentInjector([
    { provide: ElementRef, useValue: new ElementRef(element) },
    { provide: PanelSortableDirective, useValue: grid },
  ], null);
  injectors.push(injector);
  const item = runInInjectionContext(injector, () => new PanelSortItemDirective());
  item.panelSortItem = id; item.sortIndex = index; item.sortDisabled = false; item.ngOnChanges();
  items.set(id, item);
}
function render() {
  for (const [index, id] of order.entries()) {
    container.append(elements.get(id));
    const item = items.get(id); item.sortIndex = index; item.ngOnChanges();
  }
}
grid.sortTapped.subscribe(id => state.taps.push(id));
grid.sortStarted.subscribe(() => { state.starts++; origin = [...order]; });
grid.manager.monitor.addEventListener('collision', () => state.collisions++);
grid.sortMoved.subscribe(({ from, to }) => {
  const a = order.indexOf(from), b = order.indexOf(to);
  if (a < 0 || b < 0 || a === b) return;
  const [id] = order.splice(a, 1); order.splice(b, 0, id);
  state.moves.push({ from, to }); render();
});
grid.sortFinished.subscribe(canceled => {
  state.finishes.push(canceled);
  if (canceled) { order = [...origin]; render(); }
});
window.dndFixture = {
  state, order: () => [...order], idle: () => grid.manager.dragOperation.status.idle,
  classes: () => ({ pointer: Array.from(grid.manager.sensors).some(sensor => sensor instanceof PointerSensor),
    sortable: Array.from(grid.manager.registry.droppables).every(item => item.sortable instanceof Sortable) }),
  destroy() {
    for (const item of items.values()) item.ngOnDestroy();
    grid.ngOnDestroy();
    for (const injector of injectors) injector.destroy();
  },
};
requestAnimationFrame(() => state.ready = true);
