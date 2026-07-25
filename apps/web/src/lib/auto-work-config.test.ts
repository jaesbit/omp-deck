import { describe, expect, test } from "bun:test";

import type { AutoWorkConfig } from "@omp-deck/protocol";

import { autoWorkConfigToRequest } from "./auto-work-config";

function config(overrides: Partial<AutoWorkConfig> = {}): AutoWorkConfig {
	return {
		workspaceCwd: "/work/proj",
		enabled: true,
		modelByDifficulty: { easy: null, medium: { provider: "anthropic", id: "haiku" }, hard: null },
		timeWindows: [{ start: 9, end: 17 }],
		sessionPctLimit: 25,
		weeklyPctLimit: 60,
		weeklyPctThreshold: 80,
		defaultEstimatePctByDifficulty: { easy: 5, medium: 5, hard: 5 },
		estimationBuffer: 1.3,
		timeoutMinutesByDifficulty: { easy: 30, medium: 30, hard: 30 },
		updatedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

describe("autoWorkConfigToRequest", () => {
	test("carries every mutable field from the fetched config into the PUT body", () => {
		const cfg = config();
		const body = autoWorkConfigToRequest(cfg);
		expect(body).toEqual({
			enabled: cfg.enabled,
			modelByDifficulty: cfg.modelByDifficulty,
			timeWindows: cfg.timeWindows,
			sessionPctLimit: cfg.sessionPctLimit,
			weeklyPctLimit: cfg.weeklyPctLimit,
			weeklyPctThreshold: cfg.weeklyPctThreshold,
			defaultEstimatePctByDifficulty: cfg.defaultEstimatePctByDifficulty,
			estimationBuffer: cfg.estimationBuffer,
			timeoutMinutesByDifficulty: cfg.timeoutMinutesByDifficulty,
		});
	});

	test("drops read-only identity fields not part of the write contract", () => {
		const body = autoWorkConfigToRequest(config());
		expect(body).not.toHaveProperty("workspaceCwd");
		expect(body).not.toHaveProperty("updatedAt");
	});

	test("preserves an unrelated field (defaultEstimatePctByDifficulty) when only modelByDifficulty changes", () => {
		const base = config();
		const mutated: AutoWorkConfig = {
			...base,
			modelByDifficulty: { ...base.modelByDifficulty, hard: { provider: "anthropic", id: "opus" } },
		};
		const body = autoWorkConfigToRequest(mutated);
		expect(body.defaultEstimatePctByDifficulty).toEqual(base.defaultEstimatePctByDifficulty);
		expect(body.modelByDifficulty.hard).toEqual({ provider: "anthropic", id: "opus" });
	});
});
