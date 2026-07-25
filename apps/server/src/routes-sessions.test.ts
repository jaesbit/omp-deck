/**
 * Focused tests for the `POST /sessions` (T-39) and `PUT /workspace-preferences`
 * (T-42) additions in `routes.ts`: model validation, the `resumeFromPath` +
 * model/planMode combo rejection, and workspace-default-model precedence.
 *
 * Exercises the real Hono router via `app.request()` with a hand-rolled
 * `AgentBridge` stub — no real SDK/model registry involved, matching the
 * project's existing convention of unit-testing state machines with
 * hand-rolled surfaces (see `plan-mode-bridge.test.ts`) rather than spinning
 * up the full server.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { Config } from "./config.ts";
import { closeDb, openDb } from "./db/index.ts";
import { createTask } from "./db/tasks.ts";
import { KbService } from "./kb-service.ts";
import { buildRouter } from "./routes.ts";
import type { AgentBridge, CreateSessionOpts, SessionHandle } from "./bridge/types.ts";
import { broadcastBus, type BroadcastFrame } from "./broadcast-bus.ts";
import { createAgentProfile } from "./db/agent-profiles.ts";
import type { CreateSessionResponse, ModelInfo, SessionSnapshot, SessionSummary } from "@omp-deck/protocol"

let dbDir: string | null = null;
let createCalls: CreateSessionOpts[] = [];

function fakeBridge(models: ModelInfo[]): AgentBridge {
	createCalls = [];
	return {
		async createSession(opts: CreateSessionOpts) {
			createCalls.push(opts);
			return {
				sessionId: "sess-1",
				sessionFile: "/tmp/sess-1.jsonl",
				cwd: opts.cwd,
			} as unknown as ReturnType<AgentBridge["createSession"]> extends Promise<infer T> ? T : never;
		},
		async resumeSession() {
			throw new Error("not exercised in this suite");
		},
		getSession() {
			return undefined;
		},
		async listSessions() {
			return [];
		},
		async deleteSession() {
			return { deleted: false };
		},
		trackSubscriberAdded() {},
		trackSubscriberRemoved() {},
		bumpActivity() {},
		async listModels() {
			return models;
		},
		subscribeUiFrames() {
			return () => {};
		},
		respondToUiDialog() {},
		subscribePlanModeFrames() {
			return () => {};
		},
		async respondToPlanApproval() {
			return "unknown" as const;
		},
		async dispose() {},
	} as unknown as AgentBridge;
}

function fakeConfig(defaultCwd: string): Config {
	return {
		host: "127.0.0.1",
		port: 0,
		defaultCwd,
		extraWorkspaces: [],
		devMode: true,
		title: "omp-deck",
		idleTimeoutMs: 0,
		taskRewriteTimeoutSeconds: 60,
		dbPath: ":memory:",
		uploadsRoot: path.join(os.tmpdir(), "omp-deck-uploads-test"),
	};
}

const noopService = {} as never;

function buildTestApp(bridge: AgentBridge, cwd: string, kb: KbService = noopService) {
	return buildRouter(
		bridge,
		fakeConfig(cwd),
		noopService,
		noopService,
		noopService,
		noopService,
		kb,
	);
}

const AVAILABLE_MODEL: ModelInfo = {
	provider: "anthropic",
	id: "claude-good",
	label: "Claude Good",
	isAvailable: true,
};
const UNAUTHED_MODEL: ModelInfo = {
	provider: "anthropic",
	id: "claude-noauth",
	label: "Claude No Auth",
	isAvailable: false,
};
interface ThinkingTestOptions {
	models: ModelInfo[];
	streaming?: boolean;
	planModeOverride?: boolean;
}

function buildThinkingTestHarness(options: ThinkingTestOptions) {
	const thinkingCalls: string[] = [];
	const activeModel = options.models[0] ?? AVAILABLE_MODEL;
	const handle = {
		async snapshot() {
			return {
				model: { provider: activeModel.provider, id: activeModel.id },
				...(options.planModeOverride
					? {
							planMode: {
								modelOverride: {
									model: { provider: "anthropic", id: "claude-plan" },
									pending: false,
								},
							},
						}
					: {}),
			} as unknown as SessionSnapshot;
		},
		async isStreamingNow() {
			return options.streaming ?? false;
		},
		async setThinkingLevel(level: string) {
			thinkingCalls.push(level);
		},
	} as unknown as SessionHandle;
	const bridge: AgentBridge = {
		...fakeBridge(options.models),
		getSession(id: string) {
			return id === "sess-1" ? handle : undefined;
		},
	};
	return { app: buildTestApp(bridge, process.cwd()), thinkingCalls };
}

beforeEach(() => {
	dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-deck-routes-sessions-db-"));
	openDb({ path: path.join(dbDir, "deck.db") });
});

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

describe("POST /sessions — T-39 validation", () => {
	test("rejects model combined with resumeFromPath", async () => {
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), process.cwd());
		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ resumeFromPath: "/tmp/x.jsonl", model: { provider: "anthropic", id: "claude-good" } }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/cannot be combined with resumeFromPath/);
	});

	test("rejects planMode combined with resumeFromPath", async () => {
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), process.cwd());
		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ resumeFromPath: "/tmp/x.jsonl", planMode: true }),
		});
		expect(res.status).toBe(400);
	});

	test("rejects an unknown model", async () => {
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), process.cwd());
		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd: process.cwd(), model: { provider: "nope", id: "nope" } }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/unknown model/);
	});

	test("rejects a model without configured auth", async () => {
		const app = buildTestApp(fakeBridge([UNAUTHED_MODEL]), process.cwd());
		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd: process.cwd(), model: { provider: "anthropic", id: "claude-noauth" } }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/no auth configured/);
	});

	test("creates with an explicit valid model and planMode", async () => {
		const bridge = fakeBridge([AVAILABLE_MODEL]);
		const app = buildRouter(bridge, fakeConfig(process.cwd()), noopService, noopService, noopService, noopService, noopService);
		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({
				cwd: process.cwd(),
				model: { provider: "anthropic", id: "claude-good" },
				planMode: true,
			}),
		});
		expect(res.status).toBe(200);
		expect(createCalls).toHaveLength(1);
		expect(createCalls[0]?.model).toEqual({ provider: "anthropic", id: "claude-good" });
		expect(createCalls[0]?.planMode).toBe(true);
	});

	test("falls back to the workspace default model when none is given explicitly", async () => {
		const cwd = process.cwd();
		const bridge = fakeBridge([AVAILABLE_MODEL]);
		const app = buildTestApp(bridge, cwd);

		const putRes = await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: { provider: "anthropic", id: "claude-good" } }),
		});
		expect(putRes.status).toBe(200);

		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd }),
		});
		expect(res.status).toBe(200);
		expect(createCalls[0]?.model).toEqual({ provider: "anthropic", id: "claude-good" });
	});

	test("explicit model wins over the workspace default", async () => {
		const cwd = process.cwd();
		const bridge = fakeBridge([
			AVAILABLE_MODEL,
			{ provider: "anthropic", id: "claude-explicit", label: "Explicit", isAvailable: true },
		]);
		const app = buildTestApp(bridge, cwd);

		await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: { provider: "anthropic", id: "claude-good" } }),
		});

		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd, model: { provider: "anthropic", id: "claude-explicit" } }),
		});
		expect(res.status).toBe(200);
		expect(createCalls[0]?.model).toEqual({ provider: "anthropic", id: "claude-explicit" });
	});
});

describe("POST /sessions — profileId (T-115)", () => {
	test("404 for an unknown profileId", async () => {
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), process.cwd());
		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd: process.cwd(), profileId: "ap_nope" }),
		});
		expect(res.status).toBe(404);
	});

	test("rejects profileId combined with resumeFromPath", async () => {
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), process.cwd());
		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ resumeFromPath: "/tmp/x.jsonl", profileId: "ap_whatever" }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/cannot be combined with resumeFromPath/);
	});

	test("rejects a workspace-scoped profile launched from a different cwd", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const profile = createAgentProfile({ name: "Scoped", cwd: "/tmp/some-other-project" });

		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd, profileId: profile.id }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/different workspace/);
	});

	test("a global profile (no cwd) launches from any workspace", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const profile = createAgentProfile({ name: "Global", model: { provider: "anthropic", id: "claude-good" } });

		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd, profileId: profile.id }),
		});
		expect(res.status).toBe(200);
		expect(createCalls[0]?.model).toEqual({ provider: "anthropic", id: "claude-good" });
	});

	test("forwards the profile's model, thinking, tools, spawns, and prelude to bridge.createSession", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const profile = createAgentProfile({
			name: "Full Profile",
			model: { provider: "anthropic", id: "claude-good" },
			thinking: "high",
			prelude: "Always double-check.",
			tools: { allow: ["read", "grep"] },
			subagents: { spawns: "" },
		});

		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd, profileId: profile.id }),
		});
		expect(res.status).toBe(200);
		expect(createCalls[0]?.model).toEqual({ provider: "anthropic", id: "claude-good" });
		expect(createCalls[0]?.thinking).toBe("high");
		expect(createCalls[0]?.profilePrelude).toBe("Always double-check.");
		expect(createCalls[0]?.toolNames).toEqual(["read", "grep"]);
		expect(createCalls[0]?.spawns).toBe("");
		expect(createCalls[0]?.appliedProfile).toEqual({
			id: profile.id,
			name: "Full Profile",
			model: { provider: "anthropic", id: "claude-good" },
			thinking: "high",
		});

		const body = (await res.json()) as CreateSessionResponse;
		expect(body.profile).toEqual({
			id: profile.id,
			name: "Full Profile",
			appliedModel: { provider: "anthropic", id: "claude-good" },
			appliedThinking: "high",
		});
	});

	test("an explicit request model wins over the profile's model", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(
			fakeBridge([AVAILABLE_MODEL, { provider: "anthropic", id: "claude-explicit", label: "Explicit", isAvailable: true }]),
			cwd,
		);
		const profile = createAgentProfile({ name: "Has Model", model: { provider: "anthropic", id: "claude-good" } });

		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd, profileId: profile.id, model: { provider: "anthropic", id: "claude-explicit" } }),
		});
		expect(res.status).toBe(200);
		expect(createCalls[0]?.model).toEqual({ provider: "anthropic", id: "claude-explicit" });
	});

	test("the profile's model wins over the workspace default", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(
			fakeBridge([AVAILABLE_MODEL, { provider: "anthropic", id: "claude-workspace-default", label: "WS", isAvailable: true }]),
			cwd,
		);
		await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: { provider: "anthropic", id: "claude-workspace-default" } }),
		});
		const profile = createAgentProfile({ name: "Profile Model", model: { provider: "anthropic", id: "claude-good" } });

		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd, profileId: profile.id }),
		});
		expect(res.status).toBe(200);
		expect(createCalls[0]?.model).toEqual({ provider: "anthropic", id: "claude-good" });
	});

	test("an explicit thinking: null wins over the profile's thinking (explicit clear, not a fall-through)", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const profile = createAgentProfile({
			name: "Has Thinking",
			model: { provider: "anthropic", id: "claude-good" },
			thinking: "high",
		});

		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd, profileId: profile.id, thinking: null }),
		});
		expect(res.status).toBe(200);
		expect(createCalls[0]?.thinking).toBeUndefined();
	});

	test("a session created without profileId omits toolNames/spawns/profilePrelude/appliedProfile", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const res = await app.request("/sessions", { method: "POST", body: JSON.stringify({ cwd }) });
		expect(res.status).toBe(200);
		expect(createCalls[0]?.toolNames).toBeUndefined();
		expect(createCalls[0]?.spawns).toBeUndefined();
		expect(createCalls[0]?.profilePrelude).toBeUndefined();
		expect(createCalls[0]?.appliedProfile).toBeUndefined();
		expect(createCalls[0]?.settingsOverrides).toBeUndefined();
		const body = (await res.json()) as CreateSessionResponse;
		expect(body.profile).toBeUndefined();
	});
	test("maps phase-2 permissions and subagent fields to settingsOverrides (T-117)", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const profile = createAgentProfile({
			name: "Phase2 Profile",
			permissions: { approvalMode: "always-ask", toolApproval: { bash: "deny" } },
			subagents: { disabledAgents: ["reviewer"], agentModelOverrides: { scout: "gpt" } },
		});

		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd, profileId: profile.id }),
		});
		expect(res.status).toBe(200);
		expect(createCalls[0]?.settingsOverrides).toEqual({
			"tools.approvalMode": "always-ask",
			"tools.approval": { bash: "deny" },
			"task.disabledAgents": ["reviewer"],
			"task.agentModelOverrides": { scout: "gpt" },
		});
	});

	test("a profile without phase-2 fields omits settingsOverrides entirely", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const profile = createAgentProfile({
			name: "Phase1 Only",
			tools: { allow: ["read"] },
			subagents: { spawns: "" },
		});

		const res = await app.request("/sessions", {
			method: "POST",
			body: JSON.stringify({ cwd, profileId: profile.id }),
		});
		expect(res.status).toBe(200);
		expect(createCalls[0]?.settingsOverrides).toBeUndefined();
	});
});

describe("PUT /workspace-preferences — T-42", () => {
	test("rejects an invalid model the same way session creation does", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const res = await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: { provider: "nope", id: "nope" } }),
		});
		expect(res.status).toBe(400);
	});

	test("model: null clears an existing override", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: { provider: "anthropic", id: "claude-good" } }),
		});
		const clearRes = await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: null }),
		});
		expect(clearRes.status).toBe(200);

		const listRes = await app.request("/workspace-preferences");
		const { preferences } = (await listRes.json()) as { preferences: Array<{ cwd: string; model?: unknown }> };
		expect(preferences.find((p) => p.cwd === cwd)).toBeUndefined();
	});

	test("GET /workspaces surfaces the stored default model", async () => {
		const cwd = process.cwd();
		const bridge = fakeBridge([AVAILABLE_MODEL]);
		const app = buildTestApp(bridge, cwd);
		await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: { provider: "anthropic", id: "claude-good" } }),
		});
		const res = await app.request("/workspaces");
		const { workspaces } = (await res.json()) as {
			workspaces: Array<{ cwd: string; defaultModel?: { provider: string; id: string } }>;
		};
		const entry = workspaces.find((w) => w.cwd === cwd);
		expect(entry?.defaultModel).toEqual({ provider: "anthropic", id: "claude-good" });
	});

	test("defaultProfileId (T-116): a matching-cwd profile round-trips and shows up in GET /workspaces", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const profile = createAgentProfile({ name: "Ws Default", cwd });

		const res = await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: null, defaultProfileId: profile.id }),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { defaultProfileId?: string };
		expect(body.defaultProfileId).toBe(profile.id);

		const workspacesRes = await app.request("/workspaces");
		const { workspaces } = (await workspacesRes.json()) as {
			workspaces: Array<{ cwd: string; defaultProfileId?: string }>;
		};
		expect(workspaces.find((w) => w.cwd === cwd)?.defaultProfileId).toBe(profile.id);
	});

	test("defaultProfileId (T-116): a global profile (no cwd) is also accepted", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const profile = createAgentProfile({ name: "Global Default" });

		const res = await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: null, defaultProfileId: profile.id }),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { defaultProfileId?: string };
		expect(body.defaultProfileId).toBe(profile.id);
	});

	test("defaultProfileId (T-116): 404-equivalent 400 on an unknown profile id", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const res = await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: null, defaultProfileId: "ap_does_not_exist" }),
		});
		expect(res.status).toBe(400);
	});

	test("defaultProfileId (T-116): rejects a profile scoped to a different workspace", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const profile = createAgentProfile({ name: "Elsewhere", cwd: "/tmp/some-other-project" });
		const res = await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: null, defaultProfileId: profile.id }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/different workspace/);
	});

	test("defaultProfileId: null clears the pointer", async () => {
		const cwd = process.cwd();
		const app = buildTestApp(fakeBridge([AVAILABLE_MODEL]), cwd);
		const profile = createAgentProfile({ name: "Clearable", cwd });
		await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: null, defaultProfileId: profile.id }),
		});
		const res = await app.request(`/workspace-preferences?cwd=${encodeURIComponent(cwd)}`, {
			method: "PUT",
			body: JSON.stringify({ model: null, defaultProfileId: null }),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as { defaultProfileId?: string };
		expect(body.defaultProfileId).toBeUndefined();
	});
});

describe("PATCH /sessions/:id — T-93 thinking", () => {
	test("applies off and an active model's advertised thinking level, broadcasting each change", async () => {
		const thinkingModel: ModelInfo = {
			...AVAILABLE_MODEL,
			thinkingLevels: ["low"],
		};
		const { app, thinkingCalls } = buildThinkingTestHarness({ models: [thinkingModel] });
		const frames: BroadcastFrame[] = [];
		const unsub = broadcastBus.subscribe((frame) => frames.push(frame));
		try {
			const off = await app.request("/sessions/sess-1", {
				method: "PATCH",
				body: JSON.stringify({ thinking: "off" }),
			});
			const low = await app.request("/sessions/sess-1", {
				method: "PATCH",
				body: JSON.stringify({ thinking: "low" }),
			});

			expect(off.status).toBe(200);
			expect(low.status).toBe(200);
			expect(thinkingCalls).toEqual(["off", "low"]);
			expect(frames.filter((frame) => frame.type === "sessions_changed")).toHaveLength(2);
		} finally {
			unsub();
		}
	});

	test("rejects a combined model and thinking patch before either setter or broadcast", async () => {
		const modelCalls: Array<{ provider: string; id: string }> = [];
		const thinkingCalls: string[] = [];
		const handle = {
			async setModel(model: { provider: string; id: string }) {
				modelCalls.push(model);
			},
			async setThinkingLevel(level: string) {
				thinkingCalls.push(level);
			},
		} as unknown as SessionHandle;
		const bridge: AgentBridge = {
			...fakeBridge([AVAILABLE_MODEL]),
			getSession(id: string) {
				return id === "sess-1" ? handle : undefined;
			},
		};
		const app = buildTestApp(bridge, process.cwd());
		const frames: BroadcastFrame[] = [];
		const unsub = broadcastBus.subscribe((frame) => frames.push(frame));
		try {
			const res = await app.request("/sessions/sess-1", {
				method: "PATCH",
				body: JSON.stringify({
					model: { provider: "anthropic", id: "claude-good" },
					thinking: "low",
				}),
			});

			expect(res.status).toBe(400);
			expect(modelCalls).toEqual([]);
			expect(thinkingCalls).toEqual([]);
			expect(frames.some((frame) => frame.type === "sessions_changed")).toBe(false);
		} finally {
			unsub();
		}
	});

	test("rejects non-string and blank thinking input without mutation or broadcast", async () => {
		const thinkingModel: ModelInfo = {
			...AVAILABLE_MODEL,
			thinkingLevels: ["low"],
		};
		const { app, thinkingCalls } = buildThinkingTestHarness({ models: [thinkingModel] });
		const frames: BroadcastFrame[] = [];
		const unsub = broadcastBus.subscribe((frame) => frames.push(frame));
		try {
			for (const thinking of ["", "   ", 1, null]) {
				const res = await app.request("/sessions/sess-1", {
					method: "PATCH",
					body: JSON.stringify({ thinking }),
				});
				expect(res.status).toBe(400);
			}
			expect(thinkingCalls).toEqual([]);
			expect(frames.some((frame) => frame.type === "sessions_changed")).toBe(false);
		} finally {
			unsub();
		}
	});

	test("rejects thinking when the active model does not advertise capability without mutation or broadcast", async () => {
		const { app, thinkingCalls } = buildThinkingTestHarness({ models: [AVAILABLE_MODEL] });
		const frames: BroadcastFrame[] = [];
		const unsub = broadcastBus.subscribe((frame) => frames.push(frame));
		try {
			const res = await app.request("/sessions/sess-1", {
				method: "PATCH",
				body: JSON.stringify({ thinking: "low" }),
			});
			expect(res.status).toBe(400);
			expect(thinkingCalls).toEqual([]);
			expect(frames.some((frame) => frame.type === "sessions_changed")).toBe(false);
		} finally {
			unsub();
		}
	});

	test("rejects a level absent from the active model without mutation or broadcast", async () => {
		const thinkingModel: ModelInfo = {
			...AVAILABLE_MODEL,
			thinkingLevels: ["low"],
		};
		const { app, thinkingCalls } = buildThinkingTestHarness({ models: [thinkingModel] });
		const frames: BroadcastFrame[] = [];
		const unsub = broadcastBus.subscribe((frame) => frames.push(frame));
		try {
			const res = await app.request("/sessions/sess-1", {
				method: "PATCH",
				body: JSON.stringify({ thinking: "high" }),
			});
			expect(res.status).toBe(400);
			expect(thinkingCalls).toEqual([]);
			expect(frames.some((frame) => frame.type === "sessions_changed")).toBe(false);
		} finally {
			unsub();
		}
	});

	test("rejects thinking changes during streaming without mutation or broadcast", async () => {
		const thinkingModel: ModelInfo = {
			...AVAILABLE_MODEL,
			thinkingLevels: ["low"],
		};
		const { app, thinkingCalls } = buildThinkingTestHarness({ models: [thinkingModel], streaming: true });
		const frames: BroadcastFrame[] = [];
		const unsub = broadcastBus.subscribe((frame) => frames.push(frame));
		try {
			const res = await app.request("/sessions/sess-1", {
				method: "PATCH",
				body: JSON.stringify({ thinking: "low" }),
			});
			expect(res.status).toBe(409);
			expect(thinkingCalls).toEqual([]);
			expect(frames.some((frame) => frame.type === "sessions_changed")).toBe(false);
		} finally {
			unsub();
		}
	});

	test("rejects thinking changes while Plan Mode overrides the model without mutation or broadcast", async () => {
		const thinkingModel: ModelInfo = {
			...AVAILABLE_MODEL,
			thinkingLevels: ["low"],
		};
		const { app, thinkingCalls } = buildThinkingTestHarness({ models: [thinkingModel], planModeOverride: true });
		const frames: BroadcastFrame[] = [];
		const unsub = broadcastBus.subscribe((frame) => frames.push(frame));
		try {
			const res = await app.request("/sessions/sess-1", {
				method: "PATCH",
				body: JSON.stringify({ thinking: "low" }),
			});
			expect(res.status).toBe(409);
			expect(thinkingCalls).toEqual([]);
			expect(frames.some((frame) => frame.type === "sessions_changed")).toBe(false);
		} finally {
			unsub();
		}
	});
});

describe("DELETE /sessions/:id — T-47", () => {
	test("unknown id 404s without broadcasting", async () => {
		const frames: BroadcastFrame[] = [];
		const unsub = broadcastBus.subscribe((f) => frames.push(f));
		try {
			const bridge: AgentBridge = {
				...fakeBridge([]),
				async deleteSession() {
					return { deleted: false };
				},
			};
			const app = buildTestApp(bridge, process.cwd());
			const res = await app.request("/sessions/does-not-exist", { method: "DELETE" });
			expect(res.status).toBe(404);
			expect(frames.some((f) => f.type === "sessions_changed")).toBe(false);
		} finally {
			unsub();
		}
	});

	test("known id (live or persisted) succeeds and broadcasts sessions_changed", async () => {
		const frames: BroadcastFrame[] = [];
		const unsub = broadcastBus.subscribe((f) => frames.push(f));
		try {
			const bridge: AgentBridge = {
				...fakeBridge([]),
				async deleteSession(id: string) {
					return { deleted: true, sessionPath: `/tmp/${id}.jsonl` };
				},
			};
			const app = buildTestApp(bridge, process.cwd());
			const res = await app.request("/sessions/sess-1", { method: "DELETE" });
			expect(res.status).toBe(200);
			expect(await res.json()).toEqual({ ok: true });
			expect(frames.some((f) => f.type === "sessions_changed")).toBe(true);
		} finally {
			unsub();
		}
	});
});

describe("GET /sessions/:id/history", () => {
	/**
	 * Bridge whose single live session records the (before, limit) pairs the
	 * route forwards, following the T-47 spread-and-override pattern. The
	 * handle fake is partial — the route only ever touches `getHistory`.
	 */
	function historyBridge(): { bridge: AgentBridge; calls: Array<{ before: number; limit: number }> } {
		const calls: Array<{ before: number; limit: number }> = [];
		const handle = {
			getHistory(before: number, limit: number) {
				calls.push({ before, limit });
				return { messages: [{ role: "user", content: "m0" }], startIndex: 7 };
			},
		} as unknown as SessionHandle;
		const bridge: AgentBridge = {
			...fakeBridge([]),
			getSession: (id: string) => (id === "sess-live" ? handle : undefined),
		};
		return { bridge, calls };
	}

	test("404s when the session is not active", async () => {
		const { bridge } = historyBridge();
		const app = buildTestApp(bridge, process.cwd());
		const res = await app.request("/sessions/does-not-exist/history?before=5");
		expect(res.status).toBe(404);
	});

	test("400s on a missing, negative, or non-numeric before index without touching the handle", async () => {
		const { bridge, calls } = historyBridge();
		const app = buildTestApp(bridge, process.cwd());
		for (const query of ["", "?before=-1", "?before=abc"]) {
			const res = await app.request(`/sessions/sess-live/history${query}`);
			expect(res.status).toBe(400);
		}
		expect(calls).toEqual([]);
	});

	test("forwards before/limit to the live handle and returns its page as JSON", async () => {
		const { bridge, calls } = historyBridge();
		const app = buildTestApp(bridge, process.cwd());
		const res = await app.request("/sessions/sess-live/history?before=42&limit=3");
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ messages: [{ role: "user", content: "m0" }], startIndex: 7 });
		expect(calls).toEqual([{ before: 42, limit: 3 }]);
	});

	test("before=0 is a valid cursor (empty page request, not an error)", async () => {
		const { bridge, calls } = historyBridge();
		const app = buildTestApp(bridge, process.cwd());
		const res = await app.request("/sessions/sess-live/history?before=0");
		expect(res.status).toBe(200);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.before).toBe(0);
	});

	test("clamps limit into [1, 500] and never forwards a non-finite one", async () => {
		const { bridge, calls } = historyBridge();
		const app = buildTestApp(bridge, process.cwd());

		await app.request("/sessions/sess-live/history?before=10&limit=9999");
		await app.request("/sessions/sess-live/history?before=10&limit=0");
		await app.request("/sessions/sess-live/history?before=10&limit=-3");
		expect(calls.map((c) => c.limit)).toEqual([500, 1, 1]);

		// Omitted limit: the default is a tunable, so pin only the contract —
		// a finite value already inside the clamp range reaches the handle.
		await app.request("/sessions/sess-live/history?before=10");
		const forwarded = calls[3]?.limit ?? Number.NaN;
		expect(Number.isFinite(forwarded)).toBe(true);
		expect(forwarded).toBeGreaterThanOrEqual(1);
		expect(forwarded).toBeLessThanOrEqual(500);
	});
});

describe("GET /sessions/monitor", () => {
	test("returns the filtered monitoring projection for a persisted terminal error", async () => {
		const cwd = "/workspaces/monitor"
		const transcriptPath = path.join(dbDir!, "monitor-error.jsonl")
		fs.writeFileSync(
			transcriptPath,
			[
				{ type: "session", version: 3, id: "monitor-error", cwd },
				{ type: "message", message: { role: "user", content: "Deploy the release" } },
				{
					type: "message",
					message: { role: "toolResult", content: "Deployment API returned 503", isError: true },
				},
				{ type: "agent_end", stopReason: "error" },
			]
				.map((record) => JSON.stringify(record))
				.join("\n"),
			"utf8",
		)
		const monitored: SessionSummary = {
			id: "monitor-error",
			path: transcriptPath,
			cwd,
			createdAt: "2026-07-10T10:00:00.000Z",
			updatedAt: "2026-07-10T10:05:00.000Z",
			messageCount: 2,
		}
		const otherWorkspace: SessionSummary = {
			...monitored,
			id: "not-selected",
			cwd: "/workspaces/other",
			path: path.join(dbDir!, "not-selected.jsonl"),
		}
		const listCalls: Array<{ cwd?: string }> = []
		const bridge: AgentBridge = {
			...fakeBridge([]),
			async listSessions(opts: { cwd?: string }) {
				listCalls.push(opts)
				return opts.cwd === cwd ? [monitored] : [monitored, otherWorkspace]
			},
		}
		const app = buildTestApp(bridge, cwd)

		const res = await app.request(`/sessions/monitor?cwd=${encodeURIComponent(cwd)}`)

		expect(res.status).toBe(200)
		expect(await res.json()).toEqual({
			sessions: [
				{
					...monitored,
					// Scanned from the transcript: 1 user message (toolResult rows are
					// not user/assistant messages), no toolCall blocks.
					messageCount: 1,
					toolCallCount: 0,
					status: "error",
					error: "Agent turn ended with an error.",
					recentMessages: [
						{ role: "user", text: "Deploy the release" },
						{ role: "tool", text: "Deployment API returned 503", isError: true },
					],
				},
			],
		})
		expect(listCalls).toEqual([{ cwd }])
	})
})

describe("POST /tasks/:id/rewrite", () => {
	test("returns the rewrite while running in the task-rewrite integration, not the session prelude", async () => {
		const cwd = "/workspaces/rewrite"
		const task = createTask({ title: "Deploy release", body: "Document the rollback plan.", cwd })
		const kbRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omp-deck-rewrite-kb-"))
		const basePrompt = "## Shared rewrite policy\n\nKeep the requested scope."
		const userPrompt = "## Local rewrite policy\n\nKeep release terminology."
		fs.mkdirSync(path.join(kbRoot, "integrations"), { recursive: true })
		fs.writeFileSync(path.join(kbRoot, "integrations", "task-rewrite.md"), basePrompt, "utf8")
		fs.writeFileSync(path.join(kbRoot, "integrations", "task-rewrite.user.md"), userPrompt, "utf8")

		let terminalListener: ((event: unknown) => void) | undefined
		const rewriteSession = {
			sessionId: "rewrite-session",
			sessionFile: undefined,
			cwd,
			subscribe(listener: (event: unknown) => void) {
				terminalListener = listener
				return () => {}
			},
			async prompt() {
				terminalListener?.({ type: "turn_end", message: { stopReason: "end_turn" } })
			},
			snapshot() {
				return {
					messages: [
						{ role: "assistant", content: '{"title":"Clarify release deployment","body":"Document the rollback plan and deploy steps."}' },
					],
				}
			},
		} as unknown as SessionHandle
		const rewriteCalls: CreateSessionOpts[] = []
		const bridge: AgentBridge = {
			...fakeBridge([]),
			async createSession(opts: CreateSessionOpts) {
				rewriteCalls.push(opts)
				return rewriteSession
			},
			async deleteSession() {
				return { deleted: true }
			},
		}

		try {
			const res = await buildTestApp(bridge, cwd, new KbService({ root: kbRoot })).request(`/tasks/${task.id}/rewrite`, {
				method: "POST",
			})

			expect(res.status).toBe(200)
			expect(await res.json()).toEqual({
				title: "Clarify release deployment",
				body: "Document the rollback plan and deploy steps.",
			})
			expect(rewriteCalls).toEqual([
				{
					cwd,
					internal: true,
					systemPromptOverride: `${basePrompt}\n\n${userPrompt}`,
				},
			])
		} finally {
			fs.rmSync(kbRoot, { recursive: true, force: true })
		}
	})

	test("returns timed_out when the session does not finish within taskRewriteTimeoutSeconds (T-137 wiring)", async () => {
		const kbRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omp-deck-rewrite-timeout-kb-"))
		jest.useFakeTimers()
		try {
			const cwd = "/workspaces/rewrite-timeout"
			const task = createTask({ title: "Slow task", cwd })

			let resolveSubscribed!: () => void
			const subscribed = new Promise<void>((r) => { resolveSubscribed = r })

			const slowSession = {
				sessionId: "slow-rewrite",
				sessionFile: undefined,
				cwd,
				// subscribe() is called synchronously after the timer is set in
				// waitForAutoWorkSessionTerminalResult — resolving subscribed signals
				// it is safe to advance the clock.
				subscribe(_listener: (event: unknown) => void) {
					resolveSubscribed()
					return () => {}
				},
				// Resolves immediately — route proceeds to `await terminal`,
				// which is already blocked on the fake 1ms timer.
				async prompt() {},
			} as unknown as SessionHandle

			const bridge: AgentBridge = {
				...fakeBridge([]),
				async createSession() { return slowSession },
				async deleteSession() { return { deleted: true } },
			}

			// 0.001 s * 1000 = 1 ms fake timeout
			const config = { ...fakeConfig(cwd), taskRewriteTimeoutSeconds: 0.001 }
			const app = buildRouter(bridge, config, noopService, noopService, noopService, noopService, new KbService({ root: kbRoot }))

			const resPromise = app.request(`/tasks/${task.id}/rewrite`, { method: "POST" })
			await subscribed  // timer is registered; subscription just happened
			jest.advanceTimersByTime(10)  // fire the 1ms timer

			const res = await resPromise
			expect(res.status).toBe(500)
			expect((await res.json() as { error: string }).error).toBe("rewrite session timed_out")
		} finally {
			jest.useRealTimers()
			fs.rmSync(kbRoot, { recursive: true, force: true })
		}
	})
})
