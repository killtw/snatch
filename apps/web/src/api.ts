export type Location = 'inbox' | 'later' | 'archive' | 'feed';
export type BookKind = 'pdf' | 'epub';

export interface Source {
  id: string;
  kind: 'rss' | 'email';
  address: string;
  title: string;
  autoInbox: boolean;
  fetchFullContent: boolean;
}

export type EmailAlias = { address: string | null };
export type BookPosition = { page: number } | { cfi: string };

export interface Book {
  id: string;
  kind: BookKind;
  title: string;
  author: string | null;
  page: number | null;
  cfi: string | null;
  hasCover: boolean;
  filename: string;
}

export interface Item {
  id: string;
  kind: 'web' | 'rss' | 'email' | BookKind;
  sourceId: string | null;
  url: string;
  title: string;
  location: Location;
  isRead: boolean;
  tags: string[];
  progress: number;
  status: 'pending' | 'ready' | 'blocked';
  createdAt?: string;
  publishedAt?: string | null;
  preview?: string | null;
  html: string;
  markdown: string;
  fullContentStatus?: Item['status'] | null;
  fullHtml?: string;
  fullMarkdown?: string;
}

export type ItemMetadata = Omit<Item, 'html' | 'markdown' | 'fullHtml' | 'fullMarkdown' | 'fullContentStatus'>;
export type Triage = Partial<Pick<Item, 'location' | 'isRead' | 'tags'>>;
export type Session = { user: { email: string } | null; allowSignup: boolean };

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export async function request(path: string, options?: RequestInit): Promise<Response> {
  const response = await fetch('/api' + path, options);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(response.status, typeof body?.error === 'string' ? body.error : 'Request failed. Try again.');
  }
  return response;
}

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await request(path, options);
  if (response.status === 204 || response.headers.get('content-length') === '0') return undefined as T;
  return response.json() as Promise<T>;
}

export function write<T = void>(path: string, method: 'POST' | 'PATCH' | 'PUT' | 'DELETE', body?: object, keepalive = false) {
  return api<T>(path, { method, body: body && JSON.stringify(body), keepalive, headers: body && { 'Content-Type': 'application/json' } });
}

export const itemPath = (id: string) => '/items/' + encodeURIComponent(id);
export const bookPath = (id: string) => '/books/' + encodeURIComponent(id);
export const feedPath = (id: string) => '/feeds/' + encodeURIComponent(id);
export const isBook = (kind: Item['kind']): kind is BookKind => kind === 'pdf' || kind === 'epub';
export const itemLabel = (item: ItemMetadata) => isBook(item.kind) ? item.kind.toUpperCase() : source(item.url) || (item.kind === 'email' ? 'Newsletter' : 'Article');

export function webUrl(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

export const source = (url: string) => webUrl(url)?.hostname.replace(/^www[.]/, '') || url;
