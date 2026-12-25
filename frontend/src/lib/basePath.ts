/** Runtime APP_BASE_PATH helpers injected by FastAPI into window.__BASE_PATH__. */

export function getBasePath(): string {
  if (typeof window === 'undefined') return '';
  const raw = ((window as unknown as { __BASE_PATH__?: string }).__BASE_PATH__ || '').trim();
  if (!raw || raw === '/') return '';
  const cleaned = `/${raw.replace(/^\/+|\/+$/g, '')}`;
  return cleaned === '/' ? '' : cleaned;
}

export function withBasePath(path: string): string {
  const base = getBasePath();
  if (!base || !path.startsWith('/')) return path;
  if (path === base || path.startsWith(`${base}/`)) return path;
  return `${base}${path}`;
}
