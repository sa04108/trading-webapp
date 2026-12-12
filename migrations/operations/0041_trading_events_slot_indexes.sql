-- 모의투자 이벤트 커서 페이지네이션 및 심각도 필터·집계용 복합 인덱스
CREATE INDEX IF NOT EXISTS `trading_events_slot_id` ON `trading_events` (`account_slot`,`id`,`deployment_id`);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `trading_events_slot_severity_id` ON `trading_events` (`account_slot`,`severity`,`id`,`deployment_id`);
