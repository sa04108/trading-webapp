-- 백테스트 자산·낙폭 시계열을 job_id당 단일 행(BLOB)으로 통합해 대량 Cascade 삭제 및 조회 비용을 줄인다.
CREATE TABLE `backtest_series` (
	`job_id` text PRIMARY KEY NOT NULL,
	`equity_blob` blob NOT NULL,
	`drawdown_blob` blob NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `backtest_jobs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `backtest_series` (`job_id`, `equity_blob`, `drawdown_blob`)
SELECT
	j.id,
	CAST(coalesce(e.equity_json, '[]') AS BLOB),
	CAST(coalesce(d.drawdown_json, '[]') AS BLOB)
FROM (
	SELECT DISTINCT job_id AS id FROM `backtest_equity_points`
	UNION
	SELECT DISTINCT job_id AS id FROM `backtest_drawdown_points`
) j
LEFT JOIN (
	SELECT job_id, json_group_array(json_array(ts_ms, equity) ORDER BY ts_ms, id) AS equity_json
	FROM `backtest_equity_points`
	GROUP BY job_id
) e ON e.job_id = j.id
LEFT JOIN (
	SELECT job_id, json_group_array(json_array(ts_ms, drawdown) ORDER BY ts_ms, id) AS drawdown_json
	FROM `backtest_drawdown_points`
	GROUP BY job_id
) d ON d.job_id = j.id;
--> statement-breakpoint
DROP TABLE `backtest_equity_points`;
--> statement-breakpoint
DROP TABLE `backtest_drawdown_points`;
