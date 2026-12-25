/** Safe internal redirect validation (prevents open redirects and login loops). */
export function sanitizeInternalRedirect(raw: string | null | undefined): string {
  const val = String(raw || '').trim();
  if (!val) return '/';
  if (!val.startsWith('/') || val.startsWith('//')) return '/';
  if (val.includes('\\') || /[\r\n\0]/.test(val)) return '/';
  if (val === '/login' || val.startsWith('/login?') || val.startsWith('/login/')) return '/';
  return val;
}

export function buildLoginRedirectUrl(pathname: string, search = '', hash = ''): string {
  const candidate = `${pathname || '/'}${search || ''}${hash || ''}`;
  const safe = sanitizeInternalRedirect(candidate);
  if (safe === '/') return '/login';
  return `/login?redirect=${encodeURIComponent(safe)}`;
}
