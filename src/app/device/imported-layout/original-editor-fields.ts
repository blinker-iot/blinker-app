import { originalBackground, type OriginalWidget } from './imported-document';

export interface EditorField {
  key: string;
  title: string;
  kind: 'text' | 'number' | 'choice' | 'icon' | 'color' | 'custom' | 'note' | 'private' | 'binding' | 'image';
  slot?: number;
  choices?: readonly (readonly [string | number | boolean, string])[];
  min?: number;
  max?: number;
  fallback?: string | number | boolean;
}

const text = (key: string, title: string, max = 128): EditorField => ({ kind: 'text', key, title, max });
const number = (key: string, title: string, min?: number, max?: number): EditorField =>
  ({ kind: 'number', key, title, min, max });
const choice = (key: string, title: string, choices: EditorField['choices'], fallback?: EditorField['fallback']): EditorField =>
  ({ kind: 'choice', key, title, choices, fallback });
const note = (title: string): EditorField => ({ kind: 'note', key: 'note', title });
const retained = (key: string, title: string): EditorField => ({ kind: 'private', key, title });
const icon = (key = 'ico', title = '显示图标'): EditorField => ({ kind: 'icon', key, title });
const color = (title: string, key = 'clr'): EditorField => ({ kind: 'color', key, title });

// These controls mirror the master widget-editor. Extra V2 controls live in
// the collapsed group to keep the old layout and order intact.
export function editorFields(widget: OriginalWidget, bindings: boolean) {
  const type = widget.type;
  const fields: EditorField[] = [];
  const extra: EditorField[] = [];
  if (!['vid', 'tim', 'deb', 'wea', 'air'].includes(type)) {
    fields.push(text('key', '组件键名'));
    if (bindings) extra.push({ kind: 'binding', title: '设备功能', key: 'binding' });
  }
  const heading = text('t0', '显示文本1');
  switch (type) {
    case 'btn':
      fields.push(choice('mode', '按键类型', [[0, '普通按键'], [1, '开关按键'], [2, '自定义']], 0));
      if (isChoice(widget['mode'], 2)) fields.push(retained('cus', '承载内容'));
      fields.push(heading, icon(), color('颜色'));
      extra.push(text('t1', '开启时文字'));
      break;
    case 'tex':
      fields.push(heading, number('size', '文本1字号', 8, 72), text('t1', '显示文本2'), icon(), color('文本1颜色'));
      extra.push(choice('align', '文本对齐', [['left', '左'], ['center', '中'], ['right', '右']], 'left'));
      break;
    case 'sli':
      fields.push(heading, choice('dir', '滑块方向', [['x', '横向'], ['y', '纵向']], 'x'),
        number('min', '最小值'), number('max', '最大值'), color('滑动条颜色'),
        note('此旧版滑块仅显示读数，不能控制设备。'));
      break;
    case 'ran':
    case 'num':
      fields.push(heading);
      if (type === 'num') {
        fields.push(text('uni', '数据单位', 24));
        extra.push(number('min', '最小值'));
      } else {
        fields.push(number('min', '最小值'));
        extra.push(number('step', '步长', 0));
      }
      fields.push(number('max', '最大值'), choice('rt', '实时数据', [[true, '启用']], false));
      if (type === 'num') fields.push(icon());
      fields.push(color(type === 'ran' ? '滑动条颜色' : '颜色'));
      break;
    case 'col':
      fields.push(heading);
      break;
    case 'cha':
      for (let i = 0; i < 3; i++) {
        const entry = Array.isArray(widget['series']) ? widget['series'][i] : undefined;
        const fallback = (name: string) => typeof entry?.[name] === 'string' ||
          (name !== 'key' && Number.isFinite(entry?.[name])) ? entry[name] : undefined;
        fields.push({ ...text('key' + i, '存储键名' + i), fallback: fallback('key') },
          { ...text('t' + i, '显示文本' + i), fallback: fallback('label') },
          { ...color('数据颜色' + i, 'clr' + (i || '')), fallback: fallback('color') });
      }
      break;
    case 'deb':
      fields.push(choice('mode', '显示内容', [[0, '显示收发数据'], [1, '显示接收数据']], 0));
      break;
    case 'vid':
      fields.push(retained('url', 'URL'), choice('str', '视频流', [['mjpg', 'mjpg'], ['hls', 'hls']]));
      if (widget['str'] === 'hls') fields.push(choice('mode', '自动播放', [[0, '自动播放'], [1, '手动播放']], 0));
      break;
    case 'img': {
      for (let i = 0; i < 5; i++) fields.push({ kind: 'image', key: 'image' + i, slot: i, title: '图片' + i });
      fields.push(choice('img', '默认图片', [[0, '0'], [1, '1'], [2, '2'], [3, '3'], [4, '4']], 0));
      break;
    }
    case 'tab':
      for (let i = 0; i < 5; i++) fields.push(text('t' + i, '显示文本' + i), icon('ico' + (i || ''), '显示图标' + i));
      break;
    case 'inp':
      fields.push(choice('inputMode', '输入方式', [['text', '文字'], ['number', '数字']], 'text'));
      if (widget['inputMode'] === 'number') {
        fields.push(heading, number('min', '最小值'), number('max', '最大值'), number('step', '步长', 0));
      } else fields.push(text('t0', '提示文字'));
      break;
    case 'tim':
      fields.push(note('该组件没有提供可设置的参数'));
      break;
    default:
      extra.push(heading);
  }
  if (type !== 'deb') {
    const backgrounds: [number, string][] = [[0, '正常'], [1, '半透明'], [2, '透明']];
    if (type === 'btn' || type === 'tim' || widget.bg === 3) backgrounds.push([3, '圆形']);
    fields.push(choice('bg', '背景设置', backgrounds, originalBackground(widget)));
  }
  for (const field of fields) {
    if (field.kind === 'color') extra.push({ ...field, kind: 'custom' });
    if (field.kind === 'icon') extra.push(text(field.key, field.title, 80));
  }
  if (!fields.some(field => field.kind === 'color')) extra.push({ kind: 'custom', key: 'clr', title: '颜色' });
  extra.push(number('x', '左侧空列', 0, 7), number('y', '上方空行', 0, 199),
    number('cols', '宽度（列）', 1, 8), number('rows', '高度（行）', 1, 200),
    choice('layerIndex', '图层', [[0, '底层'], [1, '普通'], [2, '顶层']], 1));
  return { fields, extra };
}

export function isChoice(current: unknown, value: unknown): boolean {
  if (current === value) return true;
  if (value === true) return current === 1 || current === '1' || current === 'true';
  return typeof value === 'number' && String(value) === current;
}
