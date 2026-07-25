-- 026-auto-work-difficulty-estimates.sql
--
-- T-138: migrates the auto-work cost-estimate/timeout config off the
-- priority axis onto difficulty, completing the migration T-109 started for
-- model selection (which already moved to model_by_difficulty and stopped
-- consulting model_by_priority). Existing per-priority JSON is bucketed
-- P0/P1→hard, P2/P3→medium, P4/P5→easy (mirrors how priority ordered
-- urgency/effort before difficulty existed) so a workspace's customized
-- budgets/timeouts translate instead of silently resetting. Malformed JSON
-- rows are left on the column DEFAULT rather than aborting the migration.

ALTER TABLE auto_work_config
    ADD COLUMN default_estimate_pct_by_difficulty TEXT NOT NULL DEFAULT '{"easy":5,"medium":10,"hard":20}';

ALTER TABLE auto_work_config
    ADD COLUMN timeout_minutes_by_difficulty TEXT NOT NULL DEFAULT '{"easy":45,"medium":60,"hard":120}';

UPDATE auto_work_config
SET default_estimate_pct_by_difficulty = json_object(
        'easy', (json_extract(default_estimate_pct_by_priority, '$.P4') + json_extract(default_estimate_pct_by_priority, '$.P5')) / 2.0,
        'medium', (json_extract(default_estimate_pct_by_priority, '$.P2') + json_extract(default_estimate_pct_by_priority, '$.P3')) / 2.0,
        'hard', (json_extract(default_estimate_pct_by_priority, '$.P0') + json_extract(default_estimate_pct_by_priority, '$.P1')) / 2.0
    )
WHERE json_valid(default_estimate_pct_by_priority);

UPDATE auto_work_config
SET timeout_minutes_by_difficulty = json_object(
        'easy', (json_extract(timeout_minutes_by_priority, '$.P4') + json_extract(timeout_minutes_by_priority, '$.P5')) / 2.0,
        'medium', (json_extract(timeout_minutes_by_priority, '$.P2') + json_extract(timeout_minutes_by_priority, '$.P3')) / 2.0,
        'hard', (json_extract(timeout_minutes_by_priority, '$.P0') + json_extract(timeout_minutes_by_priority, '$.P1')) / 2.0
    )
WHERE json_valid(timeout_minutes_by_priority);

-- Drop the now-unused priority-keyed columns. model_by_priority has been
-- dead weight since T-109 (model selection reads model_by_difficulty only).
ALTER TABLE auto_work_config DROP COLUMN default_estimate_pct_by_priority;
ALTER TABLE auto_work_config DROP COLUMN timeout_minutes_by_priority;
ALTER TABLE auto_work_config DROP COLUMN model_by_priority;
