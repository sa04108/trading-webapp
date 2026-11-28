import { EventEmitter } from "node:events";
import { and, count, desc, eq, inArray, sql } from "drizzle-orm";
import type { AppDatabase } from "../../../../runtime/shared/db/database.js";
import { notifications } from "../../../shared/db/notification-schema.js";
import type { Clock } from "../../../../runtime/shared/clock.js";
import { newId } from "../../../../runtime/shared/ids.js";

export type NotificationType = "backtest" | "data-sync" | "trading";
export type NotificationSeverity = "info" | "error";

export interface NotificationInput {
  readonly type: NotificationType;
  readonly severity: NotificationSeverity;
  readonly title: string;
  readonly body?: string | null;
  readonly link?: string | null;
}

export type NotificationRow = typeof notifications.$inferSelect;
export interface NotificationListItem extends NotificationRow {
  /** 목록 응답에서 본문이 첫 줄·길이 상한으로 잘렸으면 true다. */
  readonly bodyTruncated: boolean;
}

/**
 * 목록 상한 (설계 2026-08-03-notification-center). 7일 보관에서 이 상한을 넘는 경우는
 * 드물고, 넘치면 오래된 것이 잘린다 — 페이징 대신 상한이다.
 */
const LIST_LIMIT = 200;
const BODY_PREVIEW_LIMIT = 240;
// 저장된 과거 알림도 현재 실험 명칭으로 표시하되 원본 기록은 보존한다.
const experimentTitle = (value: string) => value.replace(/난수(?: 시드)? 실험/g, "설정 탐색 실험");

function notificationSelection(severity: NotificationSeverity | undefined, excludeIds: readonly string[]) {
  return and(
    severity === undefined ? undefined : eq(notifications.severity, severity),
    excludeIds.length ? sql`${notifications.id} NOT IN (SELECT value FROM json_each(${JSON.stringify(excludeIds)}))` : undefined,
  );
}

/**
 * 사용자 알림. 저장이 전달이다 — 접속 중이면 events 를 SSE 가 실어 나르고,
 * 미접속 중 발생분은 다음 접속 때 목록으로 본다.
 */
export class NotificationService {
  /** 'notification' 이벤트, payload = NotificationRow. SSE 라우트가 구독한다 */
  readonly events = new EventEmitter();

  constructor(
    private readonly db: AppDatabase,
    private readonly clock: Clock,
  ) {}

  create(input: NotificationInput): NotificationRow {
    const row: NotificationRow = {
      id: newId("ntf"),
      type: input.type,
      severity: input.severity,
      title: experimentTitle(input.title),
      body: input.body ? experimentTitle(input.body) : input.body ?? null,
      link: input.link ?? null,
      read: false,
      createdAtMs: this.clock.now(),
    };
    this.db.insert(notifications).values(row).run();
    this.events.emit("notification", row);
    return row;
  }

  list(severity?: NotificationSeverity): NotificationRow[] {
    return this.db
      .select()
      .from(notifications)
      .where(severity === undefined ? undefined : eq(notifications.severity, severity))
      .orderBy(desc(notifications.createdAtMs), desc(notifications.id))
      .limit(LIST_LIMIT)
      .all()
      .map(row => ({ ...row, title: experimentTitle(row.title), body: row.body ? experimentTitle(row.body) : row.body }));
  }

  /** HTTP 목록 응답용 경량 조회. 접힌 한 줄 표시분만 잘라 읽고 전체 본문은 단건 조회로 미룬다. */
  listPreviews(severity?: NotificationSeverity): NotificationListItem[] {
    const rows = this.db
      .select({
        id: notifications.id,
        type: notifications.type,
        severity: notifications.severity,
        title: notifications.title,
        bodyPreview: sql<string | null>`CASE WHEN ${notifications.body} IS NULL THEN NULL ELSE substr(${notifications.body}, 1, ${BODY_PREVIEW_LIMIT + 1}) END`,
        bodyLength: sql<number | null>`CASE WHEN ${notifications.body} IS NULL THEN NULL ELSE length(${notifications.body}) END`,
        link: notifications.link,
        read: notifications.read,
        createdAtMs: notifications.createdAtMs,
      })
      .from(notifications)
      .where(severity === undefined ? undefined : eq(notifications.severity, severity))
      .orderBy(desc(notifications.createdAtMs), desc(notifications.id))
      .limit(LIST_LIMIT)
      .all();

    return rows.map(({ bodyPreview, bodyLength, ...rest }) => {
      if (bodyPreview === null) {
        return { ...rest, title: experimentTitle(rest.title), body: null, bodyTruncated: false };
      }
      const newlineIndex = bodyPreview.indexOf("\n");
      const hasNewline = newlineIndex !== -1;
      const firstLine = hasNewline ? bodyPreview.slice(0, newlineIndex) : bodyPreview;
      const bodyTruncated =
        hasNewline ||
        (bodyLength !== null && bodyLength > BODY_PREVIEW_LIMIT) ||
        firstLine.length > BODY_PREVIEW_LIMIT;
      return {
        ...rest,
        title: experimentTitle(rest.title),
        body: experimentTitle(firstLine.slice(0, BODY_PREVIEW_LIMIT)),
        bodyTruncated,
      };
    });
  }

  get(id: string): NotificationRow | null {
    const row = this.db
      .select()
      .from(notifications)
      .where(eq(notifications.id, id))
      .get();
    if (!row) return null;
    return {
      ...row,
      title: experimentTitle(row.title),
      body: row.body ? experimentTitle(row.body) : row.body,
    };
  }

  count(severity?: NotificationSeverity, excludeIds: readonly string[] = []): number {
    const [row] = this.db.select({ value: count() }).from(notifications)
      .where(notificationSelection(severity, excludeIds)).all();
    return row?.value ?? 0;
  }

  /** 전체 건수와 제외 ID 반영 선택 건수를 한 번의 인덱스 스캔으로 계산한다. */
  counts(severity?: NotificationSeverity, excludeIds: readonly string[] = []): { total: number; selectionCount: number } {
    if (excludeIds.length === 0) {
      const total = this.count(severity);
      return { total, selectionCount: total };
    }
    const [row] = this.db
      .select({
        total: count(),
        selectionCount: sql<number>`coalesce(sum(CASE WHEN ${notifications.id} NOT IN (SELECT value FROM json_each(${JSON.stringify(excludeIds)})) THEN 1 ELSE 0 END), 0)`,
      })
      .from(notifications)
      .where(severity === undefined ? undefined : eq(notifications.severity, severity))
      .all();
    return { total: row?.total ?? 0, selectionCount: row?.selectionCount ?? 0 };
  }

  unreadCount(): number {
    // 부분 인덱스 idx_notifications_unread(WHERE read = 0)를 타도록 상수 0 비교를 사용한다.
    const [row] = this.db
      .select({ value: count() })
      .from(notifications)
      .where(sql`${notifications.read} = 0`)
      .all();
    return row?.value ?? 0;
  }

  markAllRead(): void {
    this.db
      .update(notifications)
      .set({ read: true })
      .where(sql`${notifications.read} = 0`)
      .run();
  }

  remove(ids: readonly string[]): void {
    if (ids.length === 0) return; // inArray 는 빈 배열에서 던진다
    this.db
      .delete(notifications)
      .where(inArray(notifications.id, [...ids]))
      .run();
  }

  removeAll(severity?: NotificationSeverity, excludeIds: readonly string[] = []): void {
    this.db.delete(notifications).where(notificationSelection(severity, excludeIds)).run();
  }
}
