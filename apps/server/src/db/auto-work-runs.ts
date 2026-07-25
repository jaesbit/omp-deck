/**
 * Auto Work run history and cost tracking (T-62) — persistence layer only.
 *
 * A row is inserted in status='running' the moment a run starts
 * (`startAutoWorkRun`) and closed out with tokens/pct/status when it
 * finishes (`completeAutoWorkRun`). This module does not decide *when*
 * those happen — the engine that calls these at the right lifecycle
 * moments is T-64; here we just make the calls callable and testable in
 * isolation, plus expose the two read paths (`listAutoWorkRuns`,
 * `getAutoWorkCostEstimate`) that `routes-auto-work.ts` serves.
 */

import type { AutoWorkRun, AutoWorkRunStatus, TaskDifficulty } from "@omp-deck/protocol";

import { getDb, id, nowIso } from "./index.ts";

const DEFAULT_LIST_LIMIT = 50;
const COST_ESTIMATE_SAMPLE_SIZE = 10;

interface RunRow {
	id: string;
	task_id: string;
	task_difficulty: string;
	session_id: string;
	worktree_path: string;
	started_at: string;
	completed_at: string | null;
	status: string;
	input_tokens: number | null;
	output_tokens: number | null;
	pct_consumed: number | null;
	failure_reason: string | null;
}

function rowToRun(r: RunRow): AutoWorkRun {
	return {
		id: r.id,
		taskId: r.task_id,
		taskDifficulty: r.task_difficulty as TaskDifficulty,
		sessionId: r.session_id,
		worktreePath: r.worktree_path,
		startedAt: r.started_at,
		completedAt: r.completed_at,
		status: r.status as AutoWorkRunStatus,
		inputTokens: r.input_tokens,
		outputTokens: r.output_tokens,
		pctConsumed: r.pct_consumed,
		failureReason: r.failure_reason,
	};
}

/** Record an open (status='running') run row. Returns the new row's id. */
export function startAutoWorkRun(input: {
	taskId: string;
	taskDifficulty: TaskDifficulty;
	sessionId: string;
	worktreePath: string;
}): string {
	const runId = id();
	getDb()
		.prepare<unknown, [string, string, string, string, string, string]>(
			`INSERT INTO auto_work_runs (id, task_id, task_difficulty, session_id, worktree_path, started_at, status)
			 VALUES (?, ?, ?, ?, ?, ?, 'running')`,
		)
		.run(runId, input.taskId, input.taskDifficulty, input.sessionId, input.worktreePath, nowIso());
	return runId;
}

/** Close out a run: sets completedAt, status, tokens, pct, and failure reason. */
export function completeAutoWorkRun(
	runId: string,
	patch: {
		status: Exclude<AutoWorkRunStatus, "running">;
		inputTokens?: number | null;
		outputTokens?: number | null;
		pctConsumed?: number | null;
		failureReason?: string | null;
	},
): void {
	getDb()
		.prepare<unknown, [string, string, number | null, number | null, number | null, string | null, string]>(
			`UPDATE auto_work_runs
			   SET completed_at = ?, status = ?, input_tokens = ?, output_tokens = ?,
			       pct_consumed = ?, failure_reason = ?
			 WHERE id = ?`,
		)
		.run(
			nowIso(),
			patch.status,
			patch.inputTokens ?? null,
			patch.outputTokens ?? null,
			patch.pctConsumed ?? null,
			patch.failureReason ?? null,
			runId,
		);
}

/** Look up a single run by its id. Returns undefined when not found. */
export function getAutoWorkRun(runId: string): AutoWorkRun | undefined {
	const row = getDb()
		.query<RunRow, [string]>(
			`SELECT id, task_id, task_difficulty, session_id, worktree_path, started_at, completed_at,
			        status, input_tokens, output_tokens, pct_consumed, failure_reason
			 FROM auto_work_runs WHERE id = ?`,
		)
		.get(runId) as RunRow | null;
	return row ? rowToRun(row) : undefined;
}

/** Delete a run row. Returns whether a row was actually removed. */
export function deleteAutoWorkRun(runId: string): boolean {
	const r = getDb().prepare<unknown, [string]>("DELETE FROM auto_work_runs WHERE id = ?").run(runId);
	return Number(r.changes ?? 0) > 0;
}

/** List runs, most recent first, with optional filters. */
export function listAutoWorkRuns(filter: {
	limit?: number;
	taskId?: string;
	difficulty?: TaskDifficulty;
	status?: AutoWorkRunStatus;
}): AutoWorkRun[] {
	const clauses: string[] = [];
	const params: (string | number)[] = [];

	if (filter.taskId) {
		clauses.push("task_id = ?");
		params.push(filter.taskId);
	}
	if (filter.difficulty) {
		clauses.push("task_difficulty = ?");
		params.push(filter.difficulty);
	}
	if (filter.status) {
		clauses.push("status = ?");
		params.push(filter.status);
	}

	const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
	const limit = filter.limit && filter.limit > 0 ? Math.floor(filter.limit) : DEFAULT_LIST_LIMIT;
	params.push(limit);

	const rows = getDb()
		.query<RunRow, (string | number)[]>(
			`SELECT id, task_id, task_difficulty, session_id, worktree_path, started_at, completed_at,
			        status, input_tokens, output_tokens, pct_consumed, failure_reason
			 FROM auto_work_runs
			 ${where}
			 ORDER BY started_at DESC, rowid DESC
			 LIMIT ?`,
		)
		.all(...params) as RunRow[];
	return rows.map(rowToRun);
}

/**
 * Consecutive failed/timed-out runs for `taskId` since its last successful
 * run (`completed` / `completed_pr_failed`); a success resets the streak.
 * Drives the auto-retry budget (T-100): the engine stops re-running a task
 * once this reaches `MAX_AUTO_WORK_TASK_ATTEMPTS`.
 */
export function countConsecutiveAutoWorkFailures(taskId: string): number {
	const row = getDb()
		.query<{ n: number }, [string, string]>(
			`SELECT COUNT(*) AS n
			 FROM auto_work_runs
			 WHERE task_id = ?
			   AND status IN ('failed', 'timed_out')
			   AND started_at > COALESCE((
			     SELECT MAX(started_at) FROM auto_work_runs
			     WHERE task_id = ? AND status IN ('completed', 'completed_pr_failed')
			   ), '')`,
		)
		.get(taskId, taskId);
	return row?.n ?? 0;
}

/**
 * Rolling average of `pctConsumed` over the last `COST_ESTIMATE_SAMPLE_SIZE`
 * completed runs at `difficulty`. Returns `{ avgPctConsumed: null, sampleSize: 0 }`
 * when no completed history exists yet for that difficulty.
 */
export function getAutoWorkCostEstimate(difficulty: TaskDifficulty): {
	avgPctConsumed: number | null;
	sampleSize: number;
} {
	const rows = getDb()
		.query<{ pct_consumed: number | null }, [string, number]>(
			`SELECT pct_consumed FROM auto_work_runs
			 WHERE task_difficulty = ? AND status IN ('completed', 'completed_pr_failed') AND pct_consumed IS NOT NULL
			 ORDER BY started_at DESC, rowid DESC
			 LIMIT ?`,
		)
		.all(difficulty, COST_ESTIMATE_SAMPLE_SIZE) as { pct_consumed: number | null }[];

	if (rows.length === 0) return { avgPctConsumed: null, sampleSize: 0 };

	const sum = rows.reduce((acc, r) => acc + (r.pct_consumed ?? 0), 0);
	return { avgPctConsumed: sum / rows.length, sampleSize: rows.length };
}
