export type Location = 'inbox' | 'later' | 'archive' | 'feed';

export interface Item {
  id: string;
  url: string;
  title: string;
  location: Location;
  isRead: boolean;
  tags: string[];
  progress: number;
  status: 'pending' | 'ready' | 'blocked';
  html: string;
  markdown: string;
}

export type Triage = Partial<Pick<Item, 'location' | 'isRead' | 'tags'>>;
export type Session = { user: { email: string } | null; allowSignup: boolean };

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch('/api' + path, {
    ...options,
    headers: options?.body ? { 'Content-Type': 'application/json' } : undefined,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'Request failed. Try again.');
  }
  if (response.status === 204 || response.headers.get('content-length') === '0') return undefined as T;
  return response.json() as Promise<T>;
}

export function write<T = void>(path: string, method: 'POST' | 'PATCH', body?: object, keepalive = false) {
  return api<T>(path, { method, body: body && JSON.stringify(body), keepalive });
}

export const itemPath = (id: string) => '/items/' + encodeURIComponent(id);

export function webUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

export const source = (url: string) => webUrl(url)?.hostname.replace(/^www[.]/, '') || url;
