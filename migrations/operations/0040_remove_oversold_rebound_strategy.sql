-- 폐기된 코인 전략(과매도 반등)의 모의계좌·기간검증·백테스트 기록과 작업센터 숨김 기록을 삭제한다.
DELETE FROM `job_dismissals`
WHERE `job_id` IN (
  SELECT 'crypto-backtest:' || `id` FROM `crypto_runs`
  WHERE `strategy_id` = 'crypto-oversold-rebound'
) OR `job_id` IN (
  SELECT 'crypto-validation:' || `id` FROM `crypto_validations`
  WHERE `source_job_id` IN (
    SELECT `id` FROM `crypto_runs`
    WHERE `strategy_id` = 'crypto-oversold-rebound'
  )
);
--> statement-breakpoint
DELETE FROM `crypto_paper_accounts`
WHERE `strategy_id` = 'crypto-oversold-rebound';
--> statement-breakpoint
DELETE FROM `crypto_validations`
WHERE `source_job_id` IN (
  SELECT `id` FROM `crypto_runs`
  WHERE `strategy_id` = 'crypto-oversold-rebound'
);
--> statement-breakpoint
DELETE FROM `crypto_validation_trials`
WHERE `run_id` IN (
  SELECT `id` FROM `crypto_runs`
  WHERE `strategy_id` = 'crypto-oversold-rebound'
);
--> statement-breakpoint
DELETE FROM `crypto_runs`
WHERE `strategy_id` = 'crypto-oversold-rebound';
