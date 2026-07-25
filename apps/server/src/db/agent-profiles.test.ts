/**
 * Unit tests for the agent-profiles DB layer (T-115). Boots a fresh on-disk
 * SQLite database under `os.tmpdir()` per test so migrations run end-to-end,
 * same pattern as `workspace-preferences.test.ts` / `tasks.test.ts`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { closeDb, getDb, openDb } from "./index.ts";
import {
	createAgentProfile,
	deleteAgentProfile,
	getAgentProfile,
	listAgentProfiles,
	updateAgentProfile,
} from "./agent-profiles.ts";
import { setWorkspacePreference } from "./workspace-preferences.ts";

let dbDir: string | null = null;

afterEach(() => {
	closeDb();
	if (dbDir) {
		try {
			fs.rmSync(dbDir, { recursive: true, force: true });
		} catch {
			// Windows SQLite handles can lag past close(); leaking a temp dir is
			// fine, failing the suite is not.
		}
		dbDir = null;
	}
});

function bootDb(): void {
	dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-deck-agent-profiles-db-"));
	openDb({ path: path.join(dbDir, "deck.db") });
}

describe("agent profiles — create/get/list", () => {
	test("createAgentProfile round-trips every phase-1 field", () => {
		bootDb();
		const created = createAgentProfile({
			name: "Careful Reviewer",
			cwd: "/tmp/project-a",
			description: "Read-only, thorough",
			model: { provider: "anthropic", id: "claude-good" },
			thinking: "high",
			prelude: "Always double-check before editing.",
			tools: { allow: ["read", "grep"] },
			subagents: { spawns: "" },
		});
		expect(created.id).toMatch(/^ap_/);
		expect(created.name).toBe("Careful Reviewer");
		expect(created.cwd).toBe("/tmp/project-a");
		expect(created.description).toBe("Read-only, thorough");
		expect(created.model).toEqual({ provider: "anthropic", id: "claude-good" });
		expect(created.thinking).toBe("high");
		expect(created.prelude).toBe("Always double-check before editing.");
		expect(created.tools).toEqual({ allow: ["read", "grep"] });
		expect(created.subagents).toEqual({ spawns: "" });
		expect(created.specVersion).toBe(1);

		const fetched = getAgentProfile(created.id);
		expect(fetched).toEqual(created);
	});

	test("createAgentProfile with no cwd produces a global profile", () => {
		bootDb();
		const created = createAgentProfile({ name: "Global Default" });
		expect(created.cwd).toBeUndefined();
	});

	test("createAgentProfile throws on a duplicate name within the same scope", () => {
		bootDb();
		createAgentProfile({ name: "Dup", cwd: "/tmp/project-a" });
		expect(() => createAgentProfile({ name: "Dup", cwd: "/tmp/project-a" })).toThrow(/already exists/);
	});

	test("the same name is allowed across different scopes (global vs workspace, or two workspaces)", () => {
		bootDb();
		expect(() => createAgentProfile({ name: "Reviewer" })).not.toThrow();
		expect(() => createAgentProfile({ name: "Reviewer", cwd: "/tmp/project-a" })).not.toThrow();
		expect(() => createAgentProfile({ name: "Reviewer", cwd: "/tmp/project-b" })).not.toThrow();
	});

	test("getAgentProfile returns undefined for an unknown id", () => {
		bootDb();
		expect(getAgentProfile("ap_nope")).toBeUndefined();
	});

	test("listAgentProfiles(cwd) returns global profiles plus that cwd's workspace profiles, not other workspaces'", () => {
		bootDb();
		const global = createAgentProfile({ name: "Global" });
		const scoped = createAgentProfile({ name: "Scoped", cwd: "/tmp/project-a" });
		createAgentProfile({ name: "Other Workspace", cwd: "/tmp/project-b" });

		const forA = listAgentProfiles("/tmp/project-a");
		expect(forA.map((p) => p.id).sort()).toEqual([global.id, scoped.id].sort());
	});

	test("listAgentProfiles() with no cwd returns globals only", () => {
		bootDb();
		const global = createAgentProfile({ name: "Global" });
		createAgentProfile({ name: "Scoped", cwd: "/tmp/project-a" });

		const globals = listAgentProfiles();
		expect(globals.map((p) => p.id)).toEqual([global.id]);
	});
});

describe("agent profiles — update", () => {
	test("updateAgentProfile patches only the given fields, leaving the rest untouched", () => {
		bootDb();
		const created = createAgentProfile({
			name: "Original",
			model: { provider: "anthropic", id: "claude-a" },
			thinking: "high",
		});
		const updated = updateAgentProfile(created.id, { thinking: "low" });
		expect(updated.name).toBe("Original");
		expect(updated.model).toEqual({ provider: "anthropic", id: "claude-a" });
		expect(updated.thinking).toBe("low");
	});

	test("updateAgentProfile with an explicit null clears the field", () => {
		bootDb();
		const created = createAgentProfile({ name: "Has Prelude", prelude: "some text" });
		expect(created.prelude).toBe("some text");
		const updated = updateAgentProfile(created.id, { prelude: null });
		expect(updated.prelude).toBeUndefined();
	});

	test("updateAgentProfile can rename within the same scope when the new name is free", () => {
		bootDb();
		const created = createAgentProfile({ name: "Old Name", cwd: "/tmp/project-a" });
		const updated = updateAgentProfile(created.id, { name: "New Name" });
		expect(updated.name).toBe("New Name");
	});

	test("updateAgentProfile throws when renaming to a name already used in the same scope", () => {
		bootDb();
		createAgentProfile({ name: "Taken", cwd: "/tmp/project-a" });
		const created = createAgentProfile({ name: "Free", cwd: "/tmp/project-a" });
		expect(() => updateAgentProfile(created.id, { name: "Taken" })).toThrow(/already exists/);
	});

	test("updateAgentProfile throws for an unknown id", () => {
		bootDb();
		expect(() => updateAgentProfile("ap_nope", { name: "X" })).toThrow(/unknown agent profile/);
	});
});

describe("agent profiles — delete", () => {
	test("deleteAgentProfile removes the row", () => {
		bootDb();
		const created = createAgentProfile({ name: "Doomed" });
		deleteAgentProfile(created.id);
		expect(getAgentProfile(created.id)).toBeUndefined();
	});

	test("deleteAgentProfile is idempotent for an unknown id", () => {
		bootDb();
		expect(() => deleteAgentProfile("ap_nope")).not.toThrow();
	});

	test("deleteAgentProfile clears any workspace_preferences.default_profile_id referencing it", () => {
		bootDb();
		const created = createAgentProfile({ name: "Defaulted", cwd: "/tmp/project-a" });
		setWorkspacePreference("/tmp/project-a", { provider: "anthropic", id: "claude-a" });
		getDb()
			.prepare<unknown, [string, string]>("UPDATE workspace_preferences SET default_profile_id = ? WHERE cwd = ?")
			.run(created.id, "/tmp/project-a");
		expect(
			getDb()
				.query<{ default_profile_id: string | null }, [string]>(
					"SELECT default_profile_id FROM workspace_preferences WHERE cwd = ?",
				)
				.get("/tmp/project-a")?.default_profile_id,
		).toBe(created.id);

		deleteAgentProfile(created.id);

		expect(
			getDb()
				.query<{ default_profile_id: string | null }, [string]>(
					"SELECT default_profile_id FROM workspace_preferences WHERE cwd = ?",
				)
				.get("/tmp/project-a")?.default_profile_id,
		).toBeNull();
	});
});

describe("agent profiles — tolerant spec_json parsing", () => {
	test("a malformed spec_json falls back to no declarative fields instead of throwing", () => {
		bootDb();
		const now = new Date().toISOString();
		getDb()
			.prepare<unknown, [string, string, number, string, string, string]>(
				`INSERT INTO agent_profiles (id, name, spec_version, spec_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
			)
			.run("ap_broken", "Broken", 1, "{not json", now, now);
		const profile = getAgentProfile("ap_broken");
		expect(profile).toBeDefined();
		expect(profile?.name).toBe("Broken");
		expect(profile?.model).toBeUndefined();
		expect(profile?.tools).toBeUndefined();
	});
});
