/**
 * Auto Work configuration — per-workspace enable flag, per-difficulty model
 * overrides, execution time windows, and consumption limits (T-60, migrated
 * off the priority axis onto difficulty in T-138). This is the DB layer
 * only; validation of incoming values lives in `routes-auto-work.ts` so a
 * bad request never reaches SQLite.
 *
 * Rows are optional: a workspace with no row is simply "unconfigured" and
 * `getAutoWorkConfig` returns `DEFAULT_AUTO_WORK_CONFIG` merged with its
 * `workspaceCwd`/`updatedAt` rather than inserting one eagerly. Later
 * tickets (T-62/63/64/66/67) that read this config for scheduling should
 * call `getAutoWorkConfig` too, never assume a row exists.
 */

import type { AutoWorkConfig, AutoWorkModelByDifficulty, AutoWorkTimeWindow, ModelRef, TaskDifficulty } from "@omp-deck/protocol";

import { getDb, nowIso } from "./index.ts";

const TASK_DIFFICULTIES: TaskDifficulty[] = ["easy", "medium", "hard"];

/** Default per-difficulty agent mapping — all null (no override). */
export const DEFAULT_MODEL_BY_DIFFICULTY: AutoWorkModelByDifficulty =
	Object.fromEntries(TASK_DIFFICULTIES.map((d) => [d, null])) as AutoWorkModelByDifficulty;


/** Default per-difficulty cost estimate (% of a session budget), used when no run history exists yet (T-63, migrated off priority in T-138). */
export const DEFAULT_ESTIMATE_PCT_BY_DIFFICULTY: Record<TaskDifficulty, number> = {
	easy: 5,
	medium: 10,
	hard: 20,
};

/** Default safety-buffer multiplier applied to every cost estimate (T-63) — 30% headroom. */
export const DEFAULT_ESTIMATION_BUFFER = 1.3;

/** Default per-difficulty execution timeout in minutes, used by the engine (T-64) while waiting for a session to finish (migrated off priority in T-138). */
export const DEFAULT_TIMEOUT_MINUTES_BY_DIFFICULTY: Record<TaskDifficulty, number> = {
	easy: 45,
	medium: 60,
	hard: 120,
};

/** Default weekly-usage % at which the once-per-day Telegram budget warning fires (T-67). */
export const DEFAULT_WEEKLY_PCT_THRESHOLD = 80;

/** Disabled, no model overrides, full-day window, unrestricted spend, default cost estimates. */
export const DEFAULT_AUTO_WORK_VALUES: Omit<AutoWorkConfig, "workspaceCwd" | "updatedAt"> = {
	enabled: false,
	modelByDifficulty: DEFAULT_MODEL_BY_DIFFICULTY,
	timeWindows: [{ start: 0, end: 24 }],
	sessionPctLimit: 100,
	weeklyPctLimit: 100,
	weeklyPctThreshold: DEFAULT_WEEKLY_PCT_THRESHOLD,
	defaultEstimatePctByDifficulty: DEFAULT_ESTIMATE_PCT_BY_DIFFICULTY,
	estimationBuffer: DEFAULT_ESTIMATION_BUFFER,
	timeoutMinutesByDifficulty: DEFAULT_TIMEOUT_MINUTES_BY_DIFFICULTY,
};

interface Row {
	workspace_cwd: string;
	enabled: number;
	time_windows: string; // JSON: AutoWorkTimeWindow[]
	session_pct_limit: number;
	weekly_pct_limit: number;
	weekly_pct_threshold: number;
	default_estimate_pct_by_difficulty: string;
	estimation_buffer: number;
	timeout_minutes_by_difficulty: string;
	updated_at: string;
	model_by_difficulty: string;
}

function parseTimeWindows(raw: string): AutoWorkTimeWindow[] {
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return DEFAULT_AUTO_WORK_VALUES.timeWindows;
		const windows: AutoWorkTimeWindow[] = [];
		for (const item of parsed) {
			if (
				typeof item === "object" &&
				item !== null &&
				typeof (item as Record<string, unknown>).start === "number" &&
				typeof (item as Record<string, unknown>).end === "number"
			) {
				windows.push({ start: (item as AutoWorkTimeWindow).start, end: (item as AutoWorkTimeWindow).end });
			}
		}
		return windows.length > 0 ? windows : DEFAULT_AUTO_WORK_VALUES.timeWindows;
	} catch {
		return DEFAULT_AUTO_WORK_VALUES.timeWindows;
	}
}

function rowToConfig(r: Row): AutoWorkConfig {
	let modelByDifficulty: AutoWorkModelByDifficulty;
	try {
		const parsed = JSON.parse(r.model_by_difficulty) as Partial<Record<TaskDifficulty, ModelRef | null>>;
		modelByDifficulty = Object.fromEntries(
			TASK_DIFFICULTIES.map((d) => [d, parsed[d] ?? null]),
		) as AutoWorkModelByDifficulty;
	} catch {
		modelByDifficulty = DEFAULT_MODEL_BY_DIFFICULTY;
	}
	let defaultEstimatePctByDifficulty: Record<TaskDifficulty, number>;
	try {
		const parsed = JSON.parse(r.default_estimate_pct_by_difficulty) as Partial<Record<TaskDifficulty, number>>;
		defaultEstimatePctByDifficulty = Object.fromEntries(
			TASK_DIFFICULTIES.map((d) => [d, parsed[d] ?? DEFAULT_ESTIMATE_PCT_BY_DIFFICULTY[d]]),
		) as Record<TaskDifficulty, number>;
	} catch {
		defaultEstimatePctByDifficulty = DEFAULT_ESTIMATE_PCT_BY_DIFFICULTY;
	}
	let timeoutMinutesByDifficulty: Record<TaskDifficulty, number>;
	try {
		const parsed = JSON.parse(r.timeout_minutes_by_difficulty) as Partial<Record<TaskDifficulty, number>>;
		timeoutMinutesByDifficulty = Object.fromEntries(
			TASK_DIFFICULTIES.map((d) => [d, parsed[d] ?? DEFAULT_TIMEOUT_MINUTES_BY_DIFFICULTY[d]]),
		) as Record<TaskDifficulty, number>;
	} catch {
		timeoutMinutesByDifficulty = DEFAULT_TIMEOUT_MINUTES_BY_DIFFICULTY;
	}
	return {
		workspaceCwd: r.workspace_cwd,
		enabled: r.enabled !== 0,
		modelByDifficulty,
		timeWindows: parseTimeWindows(r.time_windows),
		sessionPctLimit: r.session_pct_limit,
		weeklyPctLimit: r.weekly_pct_limit,
		weeklyPctThreshold: r.weekly_pct_threshold,
		defaultEstimatePctByDifficulty,
		estimationBuffer: r.estimation_buffer,
		timeoutMinutesByDifficulty,
		updatedAt: r.updated_at,
	};
}

/** Always resolvable — returns computed defaults when no row exists for `cwd`. */
export function getAutoWorkConfig(cwd: string): AutoWorkConfig {
	const row = getDb()
		.query<Row, [string]>(
			`SELECT workspace_cwd, enabled, model_by_difficulty, time_windows,
			        session_pct_limit, weekly_pct_limit, weekly_pct_threshold, default_estimate_pct_by_difficulty,
			        estimation_buffer, timeout_minutes_by_difficulty, updated_at
			 FROM auto_work_config WHERE workspace_cwd = ?`,
		)
		.get(cwd) as Row | null;
	if (row) return rowToConfig(row);
	return { workspaceCwd: cwd, updatedAt: nowIso(), ...DEFAULT_AUTO_WORK_VALUES };
}

/** Upserts the full config for `cwd`. Caller (`routes-auto-work.ts`) validates first. */
export function setAutoWorkConfig(
	cwd: string,
	values: Omit<AutoWorkConfig, "workspaceCwd" | "updatedAt">,
): AutoWorkConfig {
	const db = getDb();
	const now = nowIso();
	db.prepare<unknown, [string, number, string, string, number, number, number, string, number, string, string]>(
		`INSERT INTO auto_work_config
		   (workspace_cwd, enabled, model_by_difficulty, time_windows,
		    session_pct_limit, weekly_pct_limit, weekly_pct_threshold, default_estimate_pct_by_difficulty,
		    estimation_buffer, timeout_minutes_by_difficulty, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(workspace_cwd) DO UPDATE SET
		   enabled = excluded.enabled,
		   model_by_difficulty = excluded.model_by_difficulty,
		   time_windows = excluded.time_windows,
		   session_pct_limit = excluded.session_pct_limit,
		   weekly_pct_limit = excluded.weekly_pct_limit,
		   weekly_pct_threshold = excluded.weekly_pct_threshold,
		   default_estimate_pct_by_difficulty = excluded.default_estimate_pct_by_difficulty,
		   estimation_buffer = excluded.estimation_buffer,
		   timeout_minutes_by_difficulty = excluded.timeout_minutes_by_difficulty,
		   updated_at = excluded.updated_at`,
	).run(
		cwd,
		values.enabled ? 1 : 0,
		JSON.stringify(values.modelByDifficulty),
		JSON.stringify(values.timeWindows),
		values.sessionPctLimit,
		values.weeklyPctLimit,
		values.weeklyPctThreshold,
		JSON.stringify(values.defaultEstimatePctByDifficulty),
		values.estimationBuffer,
		JSON.stringify(values.timeoutMinutesByDifficulty),
		now,
	);
	return getAutoWorkConfig(cwd);
}

/** Returns all workspaces with a persisted config row — used by the global scheduler to find enabled workspaces. */
export function listAutoWorkConfigs(): AutoWorkConfig[] {
	const rows = getDb()
		.query<Row, []>(
			`SELECT workspace_cwd, enabled, model_by_difficulty, time_windows,
			        session_pct_limit, weekly_pct_limit, weekly_pct_threshold, default_estimate_pct_by_difficulty,
			        estimation_buffer, timeout_minutes_by_difficulty, updated_at
			 FROM auto_work_config`,
		)
		.all() as Row[];
	return rows.map(rowToConfig);
}
