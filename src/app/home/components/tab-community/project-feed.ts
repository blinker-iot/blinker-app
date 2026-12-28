// The public project gallery uses this exact card feed. Only request it on demand.
// Keep the response separate from the signed-in Blinker HTTP client and caches.
const HUB = 'https://hub.yiyu.pro';
export const PROJECT_FEED = HUB + '/api/v1/hub/projects?sort=views&page=1&perPage=18&view=card';

export interface ProjectCard {
  readonly id: string;
  readonly href: string;
  readonly title: string;
  readonly summary: string;
  readonly views?: number;
  readonly favorites?: number;
  readonly cover?: string;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function publicProjectCards(body: unknown): ProjectCard[] {
  const data = record(body) && body['status'] === 200 ? body['data'] : null;
  const items = record(data) ? data['items'] : null;
  if (!Array.isArray(items)) throw new Error('Invalid project feed');
  const cards: ProjectCard[] = [];
  const seen = new Set<string>();
  for (const row of items.slice(0, 18)) {
    if (!record(row) || row['visibility'] !== 'public' || row['moderation_status'] !== 'published') continue;
    const id = row['id'], title = row['title'], summary = row['summary'];
    if (typeof id !== 'string' || !/^[1-9]\d{0,19}$/.test(id) || seen.has(id)
      || typeof title !== 'string' || !title.trim() || title.length > 250) continue;
    seen.add(id);

    // Never navigate to a user-supplied source URL. Covers must belong to
    // this project and use the gallery's own download route.
    const cover = row['cover_url'];
    const file = typeof cover === 'string'
      ? /^\/api\/v1\/hub\/projects\/(\d+)\/files\/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\/download$/i.exec(cover)
      : null;
    cards.push({
      id, href: HUB + '/p/' + id, title: title.trim(),
      summary: typeof summary === 'string' && summary.length <= 1000 ? summary.trim() : '',
      views: count(row['views']), favorites: count(row['favorites']),
      cover: file?.[1] === id ? HUB + file[0] : undefined,
    });
  }
  if (items.length && !cards.length) throw new Error('No readable public project cards');
  return cards;
}

// A temporary network failure can keep the current view. A new response that
// denies access or no longer contains a published project must supersede it.
export class ProjectNetworkError extends Error {}

export async function readProjects(signal: AbortSignal): Promise<ProjectCard[]> {
  let response: Response;
  try {
    response = await fetch(PROJECT_FEED, {
      credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      headers: { Accept: 'application/json' }, signal,
    });
  } catch {
    throw new ProjectNetworkError();
  }
  if (response.status >= 500) throw new ProjectNetworkError();
  if (!response.ok) throw new Error('Project feed unavailable');
  return publicProjectCards(await response.json());
}
