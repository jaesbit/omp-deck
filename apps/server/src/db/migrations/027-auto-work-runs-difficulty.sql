-- 027-auto-work-runs-difficulty.sql
--
-- T-138: denormalize task difficulty onto auto_work_runs, mirroring the old
-- task_priority column, so the cost-estimate history query
-- (`getAutoWorkCostEstimate`) keys off difficulty instead of priority.
-- Backfilled from the current task row — best effort, since difficulty
-- wasn't tracked before T-109 — defaulting to 'medium' when the task no
-- longer exists.

ALTER TABLE auto_work_runs ADD COLUMN task_difficulty TEXT NOT NULL DEFAULT 'medium';

UPDATE auto_work_runs
SET task_difficulty = COALESCE(
    (SELECT difficulty FROM tasks WHERE tasks.id = auto_work_runs.task_id),
    'medium'
);

DROP INDEX IF EXISTS idx_auto_work_runs_priority_status_started;

ALTER TABLE auto_work_runs DROP COLUMN task_priority;

CREATE INDEX IF NOT EXISTS idx_auto_work_runs_difficulty_status_started
    ON auto_work_runs (task_difficulty, status, started_at DESC);
