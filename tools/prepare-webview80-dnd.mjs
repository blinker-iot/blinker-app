import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
export const originalHashes = Object.freeze({
  'index.js': 'f3a7d3601c9e24353dd62773924e44f4de3237a27109e9c91c0c962771c18a60',
  'utilities.js': 'f077c81c19bd21b291db2e39f4368c7f72e0f9187d388559a6ad7bf79c7cc97f',
  'sortable.js': '1309ce07def919adb9c8d468df88f7095263c3f859ed26fcae1a96e2cf3de031',
});
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
function once(source, before, after) {
  assert.equal(source.split(before).length - 1, 1, `Expected one pinned patch site: ${before}`);
  return source.replace(before, after);
}

// Leave the modern callback below unchanged. The legacy callback owns only its
// controller/source/render lifetime, including callbacks queued at disconnect.
const legacyResizeObserverSource = `function createLegacyResizeObserver(ctx) {
  const controller = ctx.dragOperation.controller;
  const source = ctx.dragOperation.source;
  let observing = true;
  const ownsGesture = () => observing && controller && !controller.signal.aborted
    && ctx.dragOperation.controller === controller && ctx.dragOperation.source === source
    && ctx.dragOperation.status.dragging && !geometryRejected(ctx.manager)
    && ctx.element.isConnected && ctx.feedbackElement.isConnected && ctx.placeholder?.isConnected;
  const observer = new ResizeObserver(() => {
    if (!ownsGesture()) return;
    try {
      assertStaticGeometry(ctx.element);
      const placeholderShape = new DOMRectangle(ctx.placeholder, {
        frameTransform: ctx.frameTransform, ignoreTransforms: true
      });
      if (!ownsGesture()) return;
      const origin = ctx.transformOrigin ?? { x: 1, y: 1 };
      const dX = (ctx.width - placeholderShape.width) * origin.x + ctx.delta.x;
      const dY = (ctx.height - placeholderShape.height) * origin.y + ctx.delta.y;
      const fixedOffset = getFixedPositionOffset();
      ctx.styles.set({
        width: placeholderShape.width - ctx.widthOffset,
        height: placeholderShape.height - ctx.heightOffset,
        top: ctx.top + dY + fixedOffset.y,
        left: ctx.left + dX + fixedOffset.x
      }, CSS_PREFIX);
      ctx.getElementMutationObserver()?.takeRecords();
      if (isTableRow(ctx.element) && isTableRow(ctx.placeholder)) {
        const cells = Array.from(ctx.element.cells);
        const placeholderCells = Array.from(ctx.placeholder.cells);
        if (!ctx.getSavedCellWidths()) ctx.setSavedCellWidths(cells.map(cell => cell.style.width));
        for (const [index, cell] of cells.entries()) {
          cell.style.width = placeholderCells[index].getBoundingClientRect().width + "px";
        }
      }
      if (!ownsGesture()) return;
      // Includes the retained base transform, border/content box and frame
      // geometry. Do not reconstruct an untransformed left+translate rectangle.
      const shape = new DOMRectangle(ctx.feedbackElement);
      if (ownsGesture()) ctx.dragOperation.shape = shape;
    } catch (error) {
      if (error.code !== "LEGACY_DND_MOTION_BLOCKED") throw error;
      if (ownsGesture()) rejectGeometry(ctx.manager, ctx.element, error, controller);
    }
  });
  const disconnect = observer.disconnect.bind(observer);
  observer.disconnect = () => { observing = false; return disconnect(); };
  return observer;
}`;

// Kept as small, reviewable substitutions against exact public release bytes.
// No dependencies are installed or mutated and no unpinned source is accepted.
export function patchSource(name, original) {
  assert.equal(sha256(original), originalHashes[name], `Upstream ${name} drifted`);
  let text = original.toString();
  if (name === 'utilities.js') {
    text = `import { isLegacyDnd, assertStaticGeometry, legacyIntersectionRoot } from '../legacy-motion.js';\n${text}`;
    text = once(text, '          root\n        }\n      ));',
      '          root: legacyIntersectionRoot(element, root)\n        }\n      ));');
    text = once(text, '        root\n      }\n    ));',
      '        root: legacyIntersectionRoot(element, root)\n      }\n    ));');
    text = once(text, 'function forceFinishAnimations(element, options) {',
      'function forceFinishAnimations(element, options) {\n  if (isLegacyDnd(element)) { assertStaticGeometry(element); return; }');
    // Legacy geometry is checked after the actual rect/style reads by
    // getProjectedTransform below. Do not scan the same subtree twice in this
    // constructor; there is no cache across measurements or user callbacks.
    text = once(text, '    const resetAnimations = forceFinishAnimations(element, {',
      '    const resetAnimations = isLegacyDnd(element) ? undefined : forceFinishAnimations(element, {');
    text = once(text, 'function getProjectedTransform(element, computedStyles) {',
      'function getProjectedTransform(element, computedStyles) {\n  if (isLegacyDnd(element)) { assertStaticGeometry(element); return null; }');
    text = once(text, 'function getFinalKeyframe(element, match) {',
      'function getFinalKeyframe(element, match) {\n  if (isLegacyDnd(element)) { assertStaticGeometry(element); return; }');
    text = once(text, 'function animateTransform({ element, keyframes, options }) {',
      'function animateTransform({ element, keyframes, options }) {\n  if (isLegacyDnd(element)) throw new Error("LEGACY_DND_MOTION_BLOCKED: animation path is disabled");');
  } else if (name === 'index.js') {
    text = `import { isLegacyDnd, legacyInteractionSelector, installManagerMotionGuard, geometryRejected, assertStaticGeometry, rejectGeometry } from '../legacy-motion.js';\n${text}`;
    text = once(text, '`* { cursor: ${cursor} !important; }`',
      '`${legacyInteractionSelector()} { cursor: ${cursor} !important; }`');
    text = once(text, 'var CSS_RULES2 = "* { user-select: none !important; -webkit-user-select: none !important; }";',
      'var CSS_RULES2 = `${legacyInteractionSelector()} { user-select: none !important; -webkit-user-select: none !important; }`;');
    text = once(text, "from '@dnd-kit/dom/utilities'", "from './utilities.js'");
    text = once(text, 'function createResizeObserver(ctx) {',
      legacyResizeObserverSource + '\nfunction createResizeObserver(ctx) {\n  if (isLegacyDnd(ctx.element)) return createLegacyResizeObserver(ctx);');
    text = once(text, '  const resizeObserver = createResizeObserver({\n    placeholder,',
      '  const resizeObserver = createResizeObserver({\n    manager,\n    placeholder,');
    text = once(text, '      modifiers\n    }));\n  }\n};\nvar _element_dec',
      '      modifiers\n    }));\n    installManagerMotionGuard(this);\n  }\n};\nvar _element_dec');
    text = once(text, '  const shape = new DOMRectangle(element, {',
      '  const legacy = isLegacyDnd(element);\n  const shape = new DOMRectangle(element, {');
    text = once(text, '  const shape = new DOMRectangle(element, {\n    frameTransform: crossFrame ? elementFrameTransform : null,\n    ignoreTransforms: !crossFrame\n  });',
      '  let shape;\n  try { shape = new DOMRectangle(element, {\n    frameTransform: crossFrame ? elementFrameTransform : null,\n    ignoreTransforms: !crossFrame\n  }); } catch (error) { if (error.code === "LEGACY_DND_MOTION_BLOCKED") return; throw error; }');
    text = once(text, '      const updatedShape = new DOMRectangle(element2);',
      '      let updatedShape;\n      try { updatedShape = new DOMRectangle(element2); } catch (error) {\n        if (error.code !== "LEGACY_DND_MOTION_BLOCKED") throw error;\n        this.shape = void 0; return;\n      }');
    text = once(text, '      if (!manager2) return;\n      let updatedShape;',
      '      if (!manager2) return;\n      if (geometryRejected(manager2)) { this.shape = void 0; return; }\n      let updatedShape;');
    text = once(text, '      if (status2.dragging) {',
      '      if (status2.dragging && !geometryRejected(manager)) {');
    text = once(text, '          dragOperation.shape = new DOMRectangle(feedbackElement);',
      '          try { dragOperation.shape = new DOMRectangle(feedbackElement); } catch (error) {\n            if (error.code !== "LEGACY_DND_MOTION_BLOCKED") throw error;\n            dragOperation.shape = null; return;\n          }');
    text = once(text, '  const placeholder = cloneElement(element);',
      '  const placeholder = cloneElement(element);\n    if (isLegacyDnd(element)) placeholder.setAttribute("data-dnd-legacy", "true");');
    text = once(text, '  feedbackElement.setAttribute(ATTRIBUTE, "true");',
      '  feedbackElement.setAttribute(ATTRIBUTE, "true");\n  if (legacy) feedbackElement.setAttribute("data-dnd-legacy", "true");');
    text = once(text, '      transform: this.overlay ? "none" : initialTransformStyle,',
      '      transform: legacy ? (this.overlay || initialTransformStyle === "none" ? "matrix(1,0,0,1,0,0)" : initialTransformStyle) : this.overlay ? "none" : initialTransformStyle,\n      ...(legacy ? { "legacy-x": `${tX}px`, "legacy-y": `${tY}px` } : {}),');
    text = once(text, '            translate: `${translate2.x}px ${translate2.y}px 0`',
      '            translate: `${translate2.x}px ${translate2.y}px 0`,\n            ...(legacy ? { "legacy-x": `${translate2.x}px`, "legacy-y": `${translate2.y}px` } : {})');
    text = once(text, '        if (!translate2 || dropAnimationConfig === null) {',
      '        if (legacy || !translate2 || dropAnimationConfig === null) {');
    text = once(text, '    feedbackElement.removeAttribute(ATTRIBUTE);',
      '    feedbackElement.removeAttribute(ATTRIBUTE);\n    if (legacy) feedbackElement.removeAttribute("data-dnd-legacy");');
    text = once(text, '`.replace(/\\n+/g, " ").replace(/\\s+/g, " ").trim();\nfunction createPlaceholder',
      `
  /* Only legacy-marked feedback uses this rule. Runtime CSS strings are not
     transformed by the Angular/esbuild CSS target. Retain the upstream base
     transform, applying pointer translation before it (CSS translate order). */
  [\${ATTRIBUTE}][data-dnd-legacy] {
    position: fixed !important;
    pointer-events: none !important;
    touch-action: none;
    z-index: 2147483647;
    top: var(\${CSS_PREFIX}top, 0px) !important;
    left: var(\${CSS_PREFIX}left, 0px) !important;
    right: auto !important;
    bottom: auto !important;
    width: var(\${CSS_PREFIX}width, auto);
    max-width: var(\${CSS_PREFIX}width, auto);
    height: var(\${CSS_PREFIX}height, auto);
    max-height: var(\${CSS_PREFIX}height, auto);
    transform: translate3d(var(\${CSS_PREFIX}legacy-x, 0px), var(\${CSS_PREFIX}legacy-y, 0px), 0) var(\${CSS_PREFIX}transform, matrix(1,0,0,1,0,0)) !important;
    transition: none !important;
    translate: none !important;
    scale: none !important;
  }
  [\${PLACEHOLDER_ATTRIBUTE}][data-dnd-legacy] { transition: none; }
  [\${PLACEHOLDER_ATTRIBUTE}='hidden'][data-dnd-legacy] { visibility: hidden; }
\`.replace(/\\n+/g, " ").replace(/\\s+/g, " ").trim();
function createPlaceholder`);
  } else if (name === 'sortable.js') {
    text = `import { isLegacyDnd } from '../legacy-motion.js';\n${text}`;
    text = once(text, "from '@dnd-kit/dom'", "from './index.js'");
    text = once(text, "from '@dnd-kit/dom/utilities'", "from './utilities.js'");
    text = once(text, '      if (!shape || !transition || idle && !transition.idle) {',
      '      if (isLegacyDnd(this.element) || !shape || !transition || idle && !transition.idle) {');
  } else throw new Error(`Unapproved module ${name}`);
  return text;
}

// Patch pinned ESM inputs in memory. esbuild resolves the real pnpm peer graph
// from their original directories. No dependency files or junctions are changed.
export async function prepareDnd() {
  const packageRoot = dirname(require.resolve('@dnd-kit/dom'));
  const metadata = JSON.parse(await readFile(resolve(packageRoot, 'package.json'), 'utf8'));
  assert.equal(metadata.version, '0.5.0', 'Unreviewed dnd-kit version');
  const directory = resolve(root, 'dist/webview80-stage/dnd');
  const files = new Map();
  for (const name of Object.keys(originalHashes)) {
    const path = resolve(packageRoot, name);
    files.set(path, patchSource(name, await readFile(path)));
  }
  const license = await readFile(resolve(packageRoot, 'LICENSE'));
  assert.equal(sha256(license), '537607e3f1533ad2c5b12978967f5ab27f34ffb7e626e321017a7ccca6cc24ff');
  const used = new Set();
  const result = await build({
    bundle: true, format: 'esm', platform: 'browser', target: 'chrome80', write: false,
    stdin: { resolveDir: root, contents: [
      "export { DragDropManager, KeyboardSensor, PointerActivationConstraints, PointerSensor } from '@dnd-kit/dom';",
      "export { Sortable, SortableKeyboardPlugin, isSortable } from '@dnd-kit/dom/sortable';",
      "export { isLegacyDnd as panelDndNoMotion } from './src/compat/dnd-webview80/legacy-motion.js';",
    ].join('\n') },
    plugins: [{name: 'pinned-webview80-feedback', setup(api) {
      api.onResolve({filter:/^\.\.\/legacy-motion\.js$/}, args => files.has(args.importer)
        ? {path: resolve(root, 'src/compat/dnd-webview80/legacy-motion.js')} : undefined);
      api.onLoad({filter:/\.js$/}, args => {
        if (!files.has(args.path)) return;
        used.add(args.path);
        return {contents: files.get(args.path), loader: 'js', resolveDir: packageRoot};
      });
    }}],
  });
  assert.deepEqual(used, new Set(files.keys()), 'Legacy drag module not included');
  await mkdir(directory, {recursive: true});
  await writeFile(resolve(directory, 'index.js'), '/*! ' + license.toString() + ' */\n' + result.outputFiles[0].text);
  await writeFile(resolve(directory, 'index.d.ts'), [
    "export { DragDropManager, KeyboardSensor, PointerActivationConstraints, PointerSensor } from '@dnd-kit/dom';",
    "export { Sortable, SortableKeyboardPlugin, isSortable } from '@dnd-kit/dom/sortable';",
    "export declare const panelDndNoMotion: () => boolean;",
  ].join('\n'));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await prepareDnd();
