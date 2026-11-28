import { describe, expect } from 'vitest';
import { eq } from 'drizzle-orm';
import { notifications } from '../../src/server/shared/db/operations-schema.js';
import { authenticatedTest as it } from '../helpers/test-fixtures.js';

describe('notification routes', () => {
  it('requires auth on every endpoint', async ({ ctx }) => {
    for (const [method, url] of [
      ['GET', '/api/v1/notifications'],
      ['GET', '/api/v1/notifications/ntf_missing'],
      ['GET', '/api/v1/notifications/unread-count'],
      ['GET', '/api/v1/notifications/events'],
      ['POST', '/api/v1/notifications/read-all'],
      ['DELETE', '/api/v1/notifications'],
    ] as const) {
      const res = await ctx.app.inject({ method, url, ...(method === 'DELETE' ? { payload: { all: true } } : {}) });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }
  });

  it('lists newest first and counts unread', async ({ ctx, cookie }) => {
    const base = Date.now();
    ctx.container.database.db
      .insert(notifications)
      .values([
        { id: 'ntf_a', type: 'backtest', severity: 'info', title: 'a', read: true, createdAtMs: base - 2 },
        { id: 'ntf_b', type: 'data-sync', severity: 'error', title: 'b', read: false, createdAtMs: base - 1 },
      ])
      .run();

    const list = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/notifications',
      cookies: { session: cookie },
    });
    expect(list.statusCode).toBe(200);
    const body = list.json() as { notifications: Array<{ id: string; read: boolean }> };
    expect(body.notifications.map((n) => n.id)).toEqual(['ntf_b', 'ntf_a']);

    const errors = await ctx.app.inject({ method: 'GET', url: '/api/v1/notifications?severity=error', cookies: { session: cookie } });
    expect(errors.statusCode).toBe(200);
    expect(errors.json().notifications.map((n: { id: string }) => n.id)).toEqual(['ntf_b']);
    const invalid = await ctx.app.inject({ method: 'GET', url: '/api/v1/notifications?severity=invalid', cookies: { session: cookie } });
    expect(invalid.statusCode).toBe(400);

    const countRes = await ctx.app.inject({
      method: 'GET',
      url: '/api/v1/notifications/unread-count',
      cookies: { session: cookie },
    });
    expect(countRes.json()).toEqual({ count: 1 });
  });

  it('SSE 연결 직후 최초 REST 조회와의 경합을 닫는 sync 이벤트를 보낸다', async ({ ctx, cookie }) => {
    const address = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(`${address}/api/v1/notifications/events`, {
        headers: { cookie: `session=${cookie}` },
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(5_000)]),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let frame = '';
      while (!/\r?\n\r?\n/.test(frame)) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('SSE 연결이 이벤트 전에 종료되었습니다');
        frame += decoder.decode(chunk.value, { stream: true });
      }
      expect(frame).toContain('event: sync');
      expect(frame).toContain('data: {}');
    } finally {
      controller.abort();
      if (reader) await reader.cancel().catch(() => undefined);
    }
  });

  it('marks all read', async ({ ctx, cookie }) => {
    ctx.container.notificationService.create({ type: 'backtest', severity: 'info', title: 'x' });

    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/notifications/read-all',
      cookies: { session: cookie },
    });
    expect(res.statusCode).toBe(204);
    expect(ctx.container.notificationService.unreadCount()).toBe(0);
  });

  it('deletes the full filtered list with exclusions and rejects malformed bulk requests', async ({ ctx, cookie }) => {
    const db = ctx.container.database.db;
    const now = Date.now();
    db.insert(notifications).values(Array.from({ length: 205 }, (_, i) => ({ id: `bulk-${i}`, type: 'backtest', severity: 'error', title: `error-${i}`, read: false, createdAtMs: now + i }))).run();
    db.insert(notifications).values({ id: 'info', type: 'backtest', severity: 'info', title: 'info', read: false, createdAtMs: now }).run();
    const get = () => ctx.app.inject({ method: 'GET', url: '/api/v1/notifications?severity=error', cookies: { session: cookie } });
    const remove = (payload: object) => ctx.app.inject({ method: 'DELETE', url: '/api/v1/notifications', cookies: { session: cookie }, payload });
    const before = (await get()).json();
    expect(before.total).toBe(205);
    expect(before.notifications).toHaveLength(200);
    for (const payload of [{ all: true, severity: 'errror' }, { all: 'true' }, { all: true, excludeIds: [42] }]) expect((await remove(payload)).statusCode).toBe(400);
    expect((await get()).json().total).toBe(205);
    expect((await remove({ all: true, severity: 'error', excludeIds: ['bulk-0'] })).statusCode).toBe(204);
    expect((await get()).json()).toMatchObject({ total: 1, notifications: [{ id: 'bulk-0' }] });
    expect(db.select().from(notifications).all().map((row) => row.id).sort()).toEqual(['bulk-0', 'info']);
    expect((await remove({ all: true, severity: 'error', excludeIds: ['bulk-0'] })).statusCode).toBe(204);
    expect((await remove({ ids: ['bulk-0'] })).statusCode).toBe(204);
    expect((await remove({ ids: ['info'] })).statusCode).toBe(204);
    expect(db.select().from(notifications).all()).toEqual([]);
  });

  it('counts only matching existing exclusions when the list changes', async ({ ctx, cookie }) => {
    const db = ctx.container.database.db;
    const now = Date.now();
    db.insert(notifications).values([
      { id: 'selection-a', type: 'backtest', severity: 'error', title: 'a', read: false, createdAtMs: now },
      { id: 'selection-b', type: 'backtest', severity: 'error', title: 'b', read: false, createdAtMs: now },
      { id: 'selection-info', type: 'backtest', severity: 'info', title: 'info', read: false, createdAtMs: now },
    ]).run();
    const list = (payload: object, authenticated = true) => ctx.app.inject({ method: 'POST', url: '/api/v1/notifications/list', ...(authenticated ? { cookies: { session: cookie } } : {}), payload });
    const payload = { severity: 'error', excludeIds: ['selection-a', 'selection-a', 'selection-info', 'missing'] };
    expect((await list(payload, false)).statusCode).toBe(401);
    expect((await list({ ...payload, unexpected: true })).statusCode).toBe(400);
    expect((await list(payload)).json()).toMatchObject({ total: 2, selectionCount: 1 });
    expect((await ctx.app.inject({ method: 'GET', url: '/api/v1/notifications?severity=error', cookies: { session: cookie } })).json()).toMatchObject({ total: 2, selectionCount: 2 });
    db.delete(notifications).where(eq(notifications.id, 'selection-a')).run();
    expect((await list(payload)).json()).toMatchObject({ total: 1, selectionCount: 1 });
  });

  it('deletes by ids, deletes all, rejects empty selection', async ({ ctx, cookie }) => {
    const service = ctx.container.notificationService;
    const a = service.create({ type: 'backtest', severity: 'info', title: 'a' });
    service.create({ type: 'backtest', severity: 'info', title: 'b' });

    const byIds = await ctx.app.inject({
      method: 'DELETE',
      url: '/api/v1/notifications',
      cookies: { session: cookie },
      payload: { ids: [a.id] },
    });
    expect(byIds.statusCode).toBe(204);
    expect(service.list().map((n) => n.title)).toEqual(['b']);

    const empty = await ctx.app.inject({
      method: 'DELETE',
      url: '/api/v1/notifications',
      cookies: { session: cookie },
      payload: {},
    });
    expect(empty.statusCode).toBe(400);

    const all = await ctx.app.inject({
      method: 'DELETE',
      url: '/api/v1/notifications',
      cookies: { session: cookie },
      payload: { all: true },
    });
    expect(all.statusCode).toBe(204);
    expect(service.list()).toEqual([]);
  });

  // 목록은 접힌 한 줄 미리보기만 내려주고, 전체 본문은 단건 API에서만 읽는다.
  it('truncates multiline or long bodies in list responses and serves full body by id', async ({ ctx, cookie }) => {
    const service = ctx.container.notificationService;
    const shortRow = service.create({ type: 'backtest', severity: 'info', title: '짧은 알림', body: '한 줄 요약' });
    const multiRow = service.create({ type: 'backtest', severity: 'error', title: '다중 줄 알림', body: '첫 번째 줄\n두 번째 상세 사유' });
    const longBody = '가'.repeat(300);
    const longRow = service.create({ type: 'data-sync', severity: 'error', title: '긴 알림', body: longBody });

    const listRes = await ctx.app.inject({ method: 'GET', url: '/api/v1/notifications', cookies: { session: cookie } });
    expect(listRes.statusCode).toBe(200);
    const items = listRes.json().notifications as Array<{ id: string; body: string | null; bodyTruncated: boolean }>;
    expect(items.find((n) => n.id === shortRow.id)).toMatchObject({ body: '한 줄 요약', bodyTruncated: false });
    expect(items.find((n) => n.id === multiRow.id)).toMatchObject({ body: '첫 번째 줄', bodyTruncated: true });
    expect(items.find((n) => n.id === longRow.id)).toMatchObject({ body: '가'.repeat(240), bodyTruncated: true });

    const detailRes = await ctx.app.inject({ method: 'GET', url: `/api/v1/notifications/${multiRow.id}`, cookies: { session: cookie } });
    expect(detailRes.statusCode).toBe(200);
    expect(detailRes.json().notification).toMatchObject({ id: multiRow.id, body: '첫 번째 줄\n두 번째 상세 사유' });

    const longDetail = await ctx.app.inject({ method: 'GET', url: `/api/v1/notifications/${longRow.id}`, cookies: { session: cookie } });
    expect(longDetail.statusCode).toBe(200);
    expect(longDetail.json().notification.body).toBe(longBody);

    const missingRes = await ctx.app.inject({ method: 'GET', url: '/api/v1/notifications/ntf_missing', cookies: { session: cookie } });
    expect(missingRes.statusCode).toBe(404);

    const sqlite = ctx.container.database.sqlite;
    const unreadPlan = (sqlite.prepare('EXPLAIN QUERY PLAN SELECT count(*) FROM notifications WHERE read = 0').all() as Array<{ detail: string }>).map((r) => r.detail).join(' ');
    expect(unreadPlan).toContain('idx_notifications_unread');
    const errorPlan = (sqlite.prepare('EXPLAIN QUERY PLAN SELECT id FROM notifications WHERE severity = ? ORDER BY created_at_ms DESC, id DESC LIMIT 200').all('error') as Array<{ detail: string }>).map((r) => r.detail).join(' ');
    expect(errorPlan).toContain('idx_notifications_severity_created');
    expect(errorPlan).not.toContain('TEMP B-TREE');
  });
});
