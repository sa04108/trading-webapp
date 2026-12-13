-- 주식 분봉 백테스트·기간검증·설정탐색·모의투자 트랙 폐기에 따라 관련 레코드와 테이블을 정리한다.
-- 최근 시세·분봉 차트 저장소(intraday_collections, Parquet 원본)는 유지한다.
DELETE FROM `job_dismissals`
WHERE `job_id` LIKE 'intraday-run:%'
   OR `job_id` LIKE 'intraday-validation:%'
   OR `job_id` IN (
     SELECT 'configuration-search:' || `id` FROM `configuration_searches`
     WHERE `mode` = 'intraday'
   );
--> statement-breakpoint
DELETE FROM `configuration_searches`
WHERE `mode` = 'intraday';
--> statement-breakpoint
DELETE FROM `intraday_collections`
WHERE `parent_run_id` IS NOT NULL;
--> statement-breakpoint
DELETE FROM `trading_orders`
WHERE `deployment_id` IN (
  SELECT `id` FROM `trading_deployments`
  WHERE json_valid(`setup_json`) AND json_extract(`setup_json`, '$.kind') = 'intraday'
);
--> statement-breakpoint
DELETE FROM `trading_events`
WHERE `deployment_id` IN (
  SELECT `id` FROM `trading_deployments`
  WHERE json_valid(`setup_json`) AND json_extract(`setup_json`, '$.kind') = 'intraday'
) OR `account_slot` IN (
  SELECT `account_slot` FROM `trading_deployments`
  WHERE json_valid(`setup_json`) AND json_extract(`setup_json`, '$.kind') = 'intraday'
);
--> statement-breakpoint
DELETE FROM `trading_toggle_jobs`
WHERE `deployment_id` IN (
  SELECT `id` FROM `trading_deployments`
  WHERE json_valid(`setup_json`) AND json_extract(`setup_json`, '$.kind') = 'intraday'
);
--> statement-breakpoint
DELETE FROM `paper_trading_orders`
WHERE `account_slot` IN (
  SELECT `account_slot` FROM `trading_deployments`
  WHERE json_valid(`setup_json`) AND json_extract(`setup_json`, '$.kind') = 'intraday'
);
--> statement-breakpoint
DELETE FROM `paper_trading_account`
WHERE `singleton` IN (
  SELECT `account_slot` FROM `trading_deployments`
  WHERE json_valid(`setup_json`) AND json_extract(`setup_json`, '$.kind') = 'intraday'
);
--> statement-breakpoint
DELETE FROM `trading_control`
WHERE `singleton` IN (
  SELECT `account_slot` FROM `trading_deployments`
  WHERE json_valid(`setup_json`) AND json_extract(`setup_json`, '$.kind') = 'intraday'
);
--> statement-breakpoint
DELETE FROM `trading_deployments`
WHERE json_valid(`setup_json`) AND json_extract(`setup_json`, '$.kind') = 'intraday';
--> statement-breakpoint
DROP TABLE IF EXISTS `intraday_benchmark_selections`;
--> statement-breakpoint
DROP TABLE IF EXISTS `intraday_validation_trials`;
--> statement-breakpoint
DROP TABLE IF EXISTS `intraday_validations`;
--> statement-breakpoint
DROP TABLE IF EXISTS `intraday_runs`;
