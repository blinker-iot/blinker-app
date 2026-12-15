// Keep the normal package untouched. Only the WebView 80 build substitutes
// this module with its isolated, version-checked drag surface.
export { DragDropManager, KeyboardSensor, PointerActivationConstraints, PointerSensor } from '@dnd-kit/dom';
export { Sortable, SortableKeyboardPlugin, isSortable } from '@dnd-kit/dom/sortable';
export const panelDndNoMotion = () => false;
