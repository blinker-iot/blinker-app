import catalog from '../../../../assets/official-templates/catalog.json';
import { readTemplateLayout } from '../../../sections/device/device-uic/original-layout-apply.service';

interface Asset {
  readonly path: string;
  readonly sha256: string;
  readonly width?: number;
  readonly height?: number;
  readonly caption?: string;
}
export interface OfficialTemplate {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly zipson: Asset;
  readonly screenshot: Asset;
  readonly projectImages: readonly Asset[];
}

// Import just the local index. Discovery and search never fetch a device or
// download layouts. Read the selected release asset only on an explicit action.
export const officialTemplates: readonly OfficialTemplate[] = catalog.items;
export const officialPoster = catalog.poster;

export async function loadOfficialLayout(item: OfficialTemplate, signal: AbortSignal): Promise<string> {
  if (!officialTemplates.includes(item) || !/^blinker-[a-z0-9-]+$/.test(item.id)
    || item.zipson.path !== 'assets/official-templates/' + item.id + '/interface.zipson') {
    throw new Error('TEMPLATE_REFERENCE');
  }
  const result = await fetch(item.zipson.path, {
    signal, credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
  });
  if (!result.ok) throw new Error('TEMPLATE_UNAVAILABLE');
  const bytes = await result.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength > 256 * 1024) throw new Error('TEMPLATE_SIZE');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(digest, n => n.toString(16).padStart(2, '0')).join('') !== item.zipson.sha256) {
    throw new Error('TEMPLATE_CHANGED');
  }
  const zipson = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  readTemplateLayout(zipson);
  return zipson;
}
