/**
 * Unit tests for `estimateTaskCostPct` (T-63). Boots a fresh on-disk
 * SQLite database per test — same pattern as `db/auto-work-runs.test.ts` —
 * since the estimate reads run history directly via `getAutoWorkCostEstimate`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { AutoWorkConfig, TaskDifficulty } from "@omp-deck/protocol";

import { closeDb, openDb } from "../db/index.ts";
import { completeAutoWorkRun, startAutoWorkRun } from "../db/auto-work-runs.ts";
import { DEFAULT_AUTO_WORK_VALUES, DEFAULT_ESTIMATE_PCT_BY_DIFFICULTY } from "../db/auto-work.ts";
import { estimateTaskCostPct } from "./estimate.ts";

let dbDir: string | null = null;

afterEach(() => {
	closeDb();
	if (dbDir) {
		try {
			fs.rmSync(dbDir, { recursive: true, force: true });
		} catch {
			// best-effort cleanup
		}
		dbDir = null;
	}
});

function bootDb(): void {
	dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-deck-auto-work-estimate-db-"));
	openDb({ path: path.join(dbDir, "deck.db") });
}

function makeConfig(overrides: Partial<AutoWorkConfig> = {}): AutoWorkConfig {
	return {
		workspaceCwd: "/tmp/project",
		updatedAt: new Date().toISOString(),
		...DEFAULT_AUTO_WORK_VALUES,
		...overrides,
	};
}

function seedCompletedRun(difficulty: TaskDifficulty, pctConsumed: number): void {
	const runId = startAutoWorkRun({
		taskId: `task-${difficulty}-${pctConsumed}`,
		taskDifficulty: difficulty,
		sessionId: "session",
		worktreePath: "/tmp/wt",
	});
	completeAutoWorkRun(runId, { status: "completed", pctConsumed });
}

describe("estimateTaskCostPct", () => {
	test("falls back to the configured default (not zero) when no history exists", () => {
		bootDb();
		const config = makeConfig();
		const estimate = estimateTaskCostPct("medium", config);
		expect(estimate).toBeCloseTo(DEFAULT_ESTIMATE_PCT_BY_DIFFICULTY.medium * config.estimationBuffer, 10);
		expect(estimate).toBeGreaterThan(0);
	});

	test("uses the rolling historical average once history exists, ignoring the default", () => {
		bootDb();
		seedCompletedRun("easy", 40);
		seedCompletedRun("easy", 20);
		const config = makeConfig();
		// avg = 30, unrelated to DEFAULT_ESTIMATE_PCT_BY_DIFFICULTY.easy (5)
		const estimate = estimateTaskCostPct("easy", config);
		expect(estimate).toBeCloseTo(30 * config.estimationBuffer, 10);
	});

	test("applies the configured buffer, not a silent 1.0", () => {
		bootDb();
		seedCompletedRun("hard", 10);
		const bufferedConfig = makeConfig({ estimationBuffer: 2 });
		const unbufferedEstimate = 10;
		const bufferedEstimate = estimateTaskCostPct("hard", bufferedConfig);
		expect(bufferedEstimate).toBe(unbufferedEstimate * 2);
		expect(bufferedEstimate).not.toBe(unbufferedEstimate);
	});

	test("all three difficulties have distinct configured defaults", () => {
		bootDb();
		const config = makeConfig();
		const estimates: number[] = (["easy", "medium", "hard"] as const).map((d) =>
			estimateTaskCostPct(d, config),
		);
		expect(new Set(estimates).size).toBe(3);
		// Sanity: harder tasks cost more than easier tasks by default.
		expect(estimates[2]!).toBeGreaterThan(estimates[0]!);
	});
});
