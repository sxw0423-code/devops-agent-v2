import { withBasePath } from '@/lib/basePath';
import type { KnowledgeDraftPayload, SSEWireEvent } from './types';

let _csrfToken = '';

export function setCsrfToken(token: string) {
  _csrfToken = token || '';
}

function getCookie(name: string): string {
  const m = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return m ? decodeURIComponent(m[1]) : '';
}

export function currentCsrfToken(): string {
  return getCookie('ops_v2_csrf') || _csrfToken;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function rawFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const method = (init.method || 'GET').toUpperCase();
  const headers = new Headers(init.headers || {});
  if (!headers.has('Content-Type') && init.body && !(init.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json');
  }
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    const csrf = currentCsrfToken();
    if (csrf) headers.set('x-csrf-token', csrf);
  }
  const resp = await fetch(withBasePath(path), { ...init, method, headers, credentials: 'include' });
  if (!resp.ok) {
    let detail = `HTTP ${resp.status}`;
    const raw = await resp.text().catch(() => '');
    if (raw) {
      try {
        const data = JSON.parse(raw);
        if (data && typeof data === 'object') {
          detail = typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail ?? data);
        } else {
          detail = String(data);
        }
      } catch {
        const trimmed = raw.trim();
        detail = trimmed.length > 300 ? `${trimmed.slice(0, 300)}…` : trimmed || detail;
      }
    }
    throw new ApiError(resp.status, detail);
  }
  return resp;
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const resp = await rawFetch(path, init);
  if (resp.status === 204) return undefined as T;
  return resp.json() as Promise<T>;
}

export async function apiFetchBlob(path: string, init: RequestInit = {}): Promise<Blob> {
  const resp = await rawFetch(path, init);
  return resp.blob();
}

async function consumeSseResponse(
  resp: Response,
  onEvent: (ev: SSEWireEvent) => void,
): Promise<void> {
  if (!resp.ok || !resp.body) {
    const text = await resp.text().catch(() => '');
    throw new ApiError(resp.status, text || `HTTP ${resp.status}`);
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const emitFrame = (frame: string) => {
    const dataLines = frame
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''));
    if (dataLines.length === 0) return;
    try {
      onEvent(JSON.parse(dataLines.join('\n').trim()) as SSEWireEvent);
    } catch {
      // ignore malformed keepalive
    }
  };
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        buf += decoder.decode();
        break;
      }
      buf += decoder.decode(value, { stream: true });
      const frames = buf.split(/\r?\n\r?\n/);
      buf = frames.pop() || '';
      for (const frame of frames) {
        emitFrame(frame);
      }
    }
    if (buf.trim()) {
      for (const frame of buf.split(/\r?\n\r?\n/)) {
        if (frame.trim()) emitFrame(frame);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function streamChat(
  body: { session_id?: string | null; message: string; explicit_domain?: string | null; knowledge_draft?: KnowledgeDraftPayload },
  onEvent: (ev: SSEWireEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const csrf = currentCsrfToken();
  if (csrf) headers['x-csrf-token'] = csrf;
  const resp = await fetch(withBasePath('/api/v2/chat/stream'), {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify(body),
    signal,
  });
  await consumeSseResponse(resp, onEvent);
}

export async function resumeSessionStream(
  sessionId: string,
  turnId: string | null,
  onEvent: (ev: SSEWireEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const qs = turnId ? `?turn_id=${encodeURIComponent(turnId)}` : '';
  const resp = await fetch(withBasePath(`/api/v2/chat/sessions/${encodeURIComponent(sessionId)}/stream${qs}`), {
    method: 'GET',
    credentials: 'include',
    signal,
  });
  await consumeSseResponse(resp, onEvent);
}
