export function isLegacyDnd(element?: Element): boolean;
export function legacyInteractionSelector(): string;
export function installLegacyMotionTracking(win?: Window): boolean;
export function assertStaticGeometry(element: Element): void;
export function legacyIntersectionRoot(element: Element, root: Document): Document | null;
export function installManagerMotionGuard(manager: import('@dnd-kit/dom').DragDropManager): void;
export function geometryRejected(manager: import('@dnd-kit/dom').DragDropManager): boolean;
export function rejectGeometry(manager: import('@dnd-kit/dom').DragDropManager, element: Element,
  error: { code?: string; message?: string }, controller: AbortController): boolean;
