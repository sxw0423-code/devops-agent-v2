import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, apiFetch, currentCsrfToken, setCsrfToken, streamChat } from './client';
import type { SSEWireEvent } from './types';

describe('apiFetch error handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses JSON detail on error responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ detail: '台账格式错误' }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );
    await expect(apiFetch('/api/v2/architecture/import/commit', { method: 'POST' })).rejects.toMatchObject({
      status: 422,
      message: '台账格式错误',
    });
  });

  it('handles plain-text 500 responses without double-reading response body stream', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('Internal Server Error', {
          status: 500,
          headers: { 'Content-Type': 'text/plain' },
        }),
      ),
    );
    let caught: unknown;
    try {
      await apiFetch('/api/v2/architecture/import/commit', { method: 'POST' });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ApiError);
    expect((caught as ApiError).status).toBe(500);
    expect((caught as ApiError).message).toBe('Internal Server Error');
  });

  it('falls back to HTTP status when error body is empty', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 502 })));
    await expect(apiFetch('/api/v2/architecture/import/preview', { method: 'POST' })).rejects.toMatchObject({
      status: 502,
      message: 'HTTP 502',
    });
  });

  it('prefers live ops_v2_csrf cookie over stale cached _csrfToken', () => {
    setCsrfToken('stale_token');
    document.cookie = 'ops_v2_csrf=fresh_cookie_token';
    expect(currentCsrfToken()).toBe('fresh_cookie_token');
    setCsrfToken('');
    document.cookie = 'ops_v2_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT';
  });

  it('parses CRLF SSE frames and flushes trailing EOF frame', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"run.start","turn_id":"t1","agent":"es_ops","data":{"session_id":"s1"}}\r\n\r\n'));
        controller.enqueue(encoder.encode('data: {"type":"run.done","turn_id":"t1","agent":"es_ops","data":{"status":"completed"}}'));
        controller.close();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })),
    );
    const events: SSEWireEvent[] = [];
    await streamChat({ message: 'hi' }, (ev) => events.push(ev));
    expect(events.map((e) => e.type)).toEqual(['run.start', 'run.done']);
  });
});
