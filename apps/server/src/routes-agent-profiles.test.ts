/**
 * Exercises the real Hono router for `/agent-profiles*` (T-115): CRUD
 * validation from the approved contract (duplicate name, oversized prelude,
 * empty tools.allow, phase-2 field rejection, model auth), and scope-aware
 * listing. Same hand-rolled `AgentBridge` stub pattern as
 * `routes-auto-work.test.ts` / `routes-sessions.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Hono } from "hono";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { AgentProfile, ListAgentProfilesResponse, ModelInfo } from "@omp-deck/protocol";

import { closeDb, openDb } from "./db/index.ts";
import { buildAgentProfilesRouter } from "./routes-agent-profiles.ts";
import type { AgentBridge } from "./bridge/types.ts";

let dbDir: string;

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

function fakeBridge(models: ModelInfo[] = []): AgentBridge {
	return {
		async listModels() {
			return models;
		},
	} as unknown as AgentBridge;
}

beforeEach(() => {
	dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-deck-routes-agent-profiles-db-"));
	openDb({ path: path.join(dbDir, "deck.db") });
});

afterEach(() => {
	closeDb();
	try {
		fs.rmSync(dbDir, { recursive: true, force: true });
	} catch {
		// best-effort cleanup
	}
});

describe("GET /agent-profiles", () => {
	test("returns globals only when cwd is absent", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		await app.request("/agent-profiles", { method: "POST", body: JSON.stringify({ name: "Global" }) });
		await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "Scoped", cwd: "/tmp/project-a" }),
		});

		const res = await app.request("/agent-profiles");
		expect(res.status).toBe(200);
		const body = (await res.json()) as ListAgentProfilesResponse;
		expect(body.profiles.map((p) => p.name)).toEqual(["Global"]);
	});

	test("returns globals plus the given cwd's workspace profiles, not other workspaces'", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		await app.request("/agent-profiles", { method: "POST", body: JSON.stringify({ name: "Global" }) });
		await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "Mine", cwd: "/tmp/project-a" }),
		});
		await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "TheirsElsewhere", cwd: "/tmp/project-b" }),
		});

		const res = await app.request(`/agent-profiles?cwd=${encodeURIComponent("/tmp/project-a")}`);
		const body = (await res.json()) as ListAgentProfilesResponse;
		expect(body.profiles.map((p) => p.name).sort()).toEqual(["Global", "Mine"]);
	});
});

describe("POST /agent-profiles", () => {
	test("creates a profile and returns the persisted row", async () => {
		const app = buildAgentProfilesRouter(fakeBridge([AVAILABLE_MODEL]));
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({
				name: "Careful Reviewer",
				model: { provider: "anthropic", id: "claude-good" },
				tools: { allow: ["read", "grep"] },
			}),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as AgentProfile;
		expect(body.id).toMatch(/^ap_/);
		expect(body.name).toBe("Careful Reviewer");
		expect(body.tools).toEqual({ allow: ["read", "grep"] });
	});

	test("rejects invalid json", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles", { method: "POST", body: "not json" });
		expect(res.status).toBe(400);
	});

	test("rejects a missing name", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles", { method: "POST", body: JSON.stringify({}) });
		expect(res.status).toBe(400);
	});

	test("rejects a name over 64 characters", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "x".repeat(65) }),
		});
		expect(res.status).toBe(400);
	});

	test("rejects a duplicate name within the same scope", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		await app.request("/agent-profiles", { method: "POST", body: JSON.stringify({ name: "Dup", cwd: "/tmp/a" }) });
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "Dup", cwd: "/tmp/a" }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/already exists/);
	});

	test("rejects a non-absolute cwd", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "Relative", cwd: "relative/path" }),
		});
		expect(res.status).toBe(400);
	});

	test("rejects a prelude over 32KiB", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "Big Prelude", prelude: "x".repeat(32 * 1024 + 1) }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/32KiB/);
	});

	test("accepts a prelude exactly at the 32KiB boundary", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "Exact Prelude", prelude: "x".repeat(32 * 1024) }),
		});
		expect(res.status).toBe(200);
	});

	test("rejects an empty tools.allow array", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "No Tools", tools: { allow: [] } }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/not be empty/);
	});

	test("rejects subagents.disabledAgents (phase 2)", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "Phase2 Subagents", subagents: { disabledAgents: ["reviewer"] } }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/phase 2/);
	});

	test("rejects subagents.agentModelOverrides (phase 2)", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "Phase2 Overrides", subagents: { agentModelOverrides: { reviewer: "gpt" } } }),
		});
		expect(res.status).toBe(400);
	});

	test("rejects permissions (phase 2)", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "Phase2 Permissions", permissions: { approvalMode: "yolo" } }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/phase 2/);
	});

	test("accepts an empty subagents.spawns string (forbids spawns)", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "No Spawns", subagents: { spawns: "" } }),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as AgentProfile;
		expect(body.subagents).toEqual({ spawns: "" });
	});

	test("rejects an unknown model", async () => {
		const app = buildAgentProfilesRouter(fakeBridge([AVAILABLE_MODEL]));
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "Bad Model", model: { provider: "nope", id: "nope" } }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/unknown model/);
	});

	test("rejects a model without configured auth", async () => {
		const app = buildAgentProfilesRouter(fakeBridge([UNAUTHED_MODEL]));
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "No Auth Model", model: { provider: "anthropic", id: "claude-noauth" } }),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as { error: string };
		expect(body.error).toMatch(/no auth configured/);
	});
});

describe("PATCH /agent-profiles/:id", () => {
	async function createProfile(app: Hono, overrides: Record<string, unknown> = {}) {
		const res = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "Base", ...overrides }),
		});
		return (await res.json()) as AgentProfile;
	}

	test("404 for an unknown id", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles/ap_nope", {
			method: "PATCH",
			body: JSON.stringify({ name: "X" }),
		});
		expect(res.status).toBe(404);
	});

	test("patches only the given field, leaving others untouched", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const created = await createProfile(app, { description: "orig" });
		const res = await app.request(`/agent-profiles/${created.id}`, {
			method: "PATCH",
			body: JSON.stringify({ description: "updated" }),
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as AgentProfile;
		expect(body.name).toBe("Base");
		expect(body.description).toBe("updated");
	});

	test("an explicit null clears a field", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const created = await createProfile(app, { description: "orig" });
		const res = await app.request(`/agent-profiles/${created.id}`, {
			method: "PATCH",
			body: JSON.stringify({ description: null }),
		});
		const body = (await res.json()) as AgentProfile;
		expect(body.description).toBeUndefined();
	});

	test("permissions: null is accepted as a no-op clear", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const created = await createProfile(app);
		const res = await app.request(`/agent-profiles/${created.id}`, {
			method: "PATCH",
			body: JSON.stringify({ permissions: null }),
		});
		expect(res.status).toBe(200);
	});

	test("rejects a non-null permissions payload (phase 2)", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const created = await createProfile(app);
		const res = await app.request(`/agent-profiles/${created.id}`, {
			method: "PATCH",
			body: JSON.stringify({ permissions: { approvalMode: "yolo" } }),
		});
		expect(res.status).toBe(400);
	});

	test("rejects renaming to a name already used in the same scope", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		await app.request("/agent-profiles", { method: "POST", body: JSON.stringify({ name: "Taken", cwd: "/tmp/a" }) });
		const created = await createProfile(app, { cwd: "/tmp/a" });
		const res = await app.request(`/agent-profiles/${created.id}`, {
			method: "PATCH",
			body: JSON.stringify({ name: "Taken" }),
		});
		expect(res.status).toBe(400);
	});
});

describe("DELETE /agent-profiles/:id", () => {
	test("404 for an unknown id", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const res = await app.request("/agent-profiles/ap_nope", { method: "DELETE" });
		expect(res.status).toBe(404);
	});

	test("deletes an existing profile", async () => {
		const app = buildAgentProfilesRouter(fakeBridge());
		const createRes = await app.request("/agent-profiles", {
			method: "POST",
			body: JSON.stringify({ name: "Doomed" }),
		});
		const created = (await createRes.json()) as AgentProfile;

		const res = await app.request(`/agent-profiles/${created.id}`, { method: "DELETE" });
		expect(res.status).toBe(200);

		const listRes = await app.request("/agent-profiles");
		const list = (await listRes.json()) as ListAgentProfilesResponse;
		expect(list.profiles.find((p) => p.id === created.id)).toBeUndefined();
	});
});
