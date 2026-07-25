/**
 * AgentProfile persistence (T-43/T-115) — named, declarative chat profiles
 * applied at session creation. This is the DB layer only: shape/reference
 * validation (name length, prelude size, model auth, phase-2 rejection)
 * lives in `routes-agent-profiles.ts` so a bad request never reaches SQLite.
 *
 * `spec_json` carries the declarative payload (model/thinking/prelude/tools/
 * subagents/permissions); parsing is tolerant (try/catch, fill missing keys
 * with absent) per the `rowToConfig` convention in `db/auto-work.ts`.
 */

import type {
	AgentProfile,
	AgentProfilePermissions,
	AgentProfileSubagents,
	AgentProfileTools,
	CreateAgentProfileRequest,
	ModelRef,
	UpdateAgentProfileRequest,
} from "@omp-deck/protocol";

import { getDb, id, nowIso } from "./index.ts";

interface Row {
	id: string;
	name: string;
	cwd: string | null;
	description: string | null;
	spec_version: number;
	spec_json: string;
	created_at: string;
	updated_at: string;
}

/** Declarative payload shape stored in `spec_json`. Mirrors the profile
 *  fields that aren't real columns. */
interface ProfileSpec {
	model?: ModelRef;
	thinking?: string;
	prelude?: string;
	tools?: AgentProfileTools;
	subagents?: AgentProfileSubagents;
	permissions?: AgentProfilePermissions;
}

const SELECT_COLUMNS = "id, name, cwd, description, spec_version, spec_json, created_at, updated_at";

function rowToProfile(r: Row): AgentProfile {
	let spec: ProfileSpec = {};
	try {
		const parsed = JSON.parse(r.spec_json) as unknown;
		if (typeof parsed === "object" && parsed !== null) spec = parsed as ProfileSpec;
	} catch {
		spec = {};
	}

	const out: AgentProfile = {
		id: r.id,
		name: r.name,
		specVersion: r.spec_version,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
	};
	if (r.cwd !== null) out.cwd = r.cwd;
	if (r.description !== null) out.description = r.description;

	if (
		spec.model &&
		typeof spec.model === "object" &&
		typeof spec.model.provider === "string" &&
		typeof spec.model.id === "string"
	) {
		out.model = { provider: spec.model.provider, id: spec.model.id };
	}
	if (typeof spec.thinking === "string") out.thinking = spec.thinking;
	if (typeof spec.prelude === "string") out.prelude = spec.prelude;
	if (spec.tools && typeof spec.tools === "object" && Array.isArray(spec.tools.allow)) {
		const allow = spec.tools.allow.filter((t): t is string => typeof t === "string");
		if (allow.length > 0) out.tools = { allow };
	}
	if (spec.subagents && typeof spec.subagents === "object") {
		const subagents: AgentProfileSubagents = {};
		if (typeof spec.subagents.spawns === "string") subagents.spawns = spec.subagents.spawns;
		if (Array.isArray(spec.subagents.disabledAgents)) {
			subagents.disabledAgents = spec.subagents.disabledAgents.filter((a): a is string => typeof a === "string");
		}
		if (spec.subagents.agentModelOverrides && typeof spec.subagents.agentModelOverrides === "object") {
			subagents.agentModelOverrides = spec.subagents.agentModelOverrides;
		}
		if (Object.keys(subagents).length > 0) out.subagents = subagents;
	}
	if (spec.permissions && typeof spec.permissions === "object") {
		out.permissions = spec.permissions;
	}
	return out;
}

/** Global profiles (`cwd IS NULL`) plus `cwd`'s workspace profiles. Absent
 *  `cwd` returns globals only. */
export function listAgentProfiles(cwd?: string): AgentProfile[] {
	const db = getDb();
	if (cwd) {
		const rows = db
			.query<Row, [string]>(
				`SELECT ${SELECT_COLUMNS} FROM agent_profiles WHERE cwd IS NULL OR cwd = ? ORDER BY (cwd IS NOT NULL), name ASC`,
			)
			.all(cwd) as Row[];
		return rows.map(rowToProfile);
	}
	const rows = db
		.query<Row, []>(`SELECT ${SELECT_COLUMNS} FROM agent_profiles WHERE cwd IS NULL ORDER BY name ASC`)
		.all() as Row[];
	return rows.map(rowToProfile);
}

export function getAgentProfile(profileId: string): AgentProfile | undefined {
	const row = getDb()
		.query<Row, [string]>(`SELECT ${SELECT_COLUMNS} FROM agent_profiles WHERE id = ?`)
		.get(profileId) as Row | null;
	return row ? rowToProfile(row) : undefined;
}

/** Case-sensitive exact match within a scope — mirrors the DB's unique
 *  index `(COALESCE(cwd,''), name)`. */
function findByScopeAndName(cwd: string | undefined, name: string, excludeId?: string): Row | undefined {
	const db = getDb();
	const row = excludeId
		? (db
				.query<Row, [string | null, string, string]>(
					`SELECT ${SELECT_COLUMNS} FROM agent_profiles WHERE COALESCE(cwd,'') = COALESCE(?,'') AND name = ? AND id != ?`,
				)
				.get(cwd ?? null, name, excludeId) as Row | null)
		: (db
				.query<Row, [string | null, string]>(
					`SELECT ${SELECT_COLUMNS} FROM agent_profiles WHERE COALESCE(cwd,'') = COALESCE(?,'') AND name = ?`,
				)
				.get(cwd ?? null, name) as Row | null);
	return row ?? undefined;
}

function specFromCreate(input: CreateAgentProfileRequest): ProfileSpec {
	const spec: ProfileSpec = {};
	if (input.model) spec.model = input.model;
	if (input.thinking !== undefined) spec.thinking = input.thinking;
	if (input.prelude !== undefined) spec.prelude = input.prelude;
	if (input.tools) spec.tools = input.tools;
	if (input.subagents) spec.subagents = input.subagents;
	if (input.permissions) spec.permissions = input.permissions;
	return spec;
}

/** Throws when the (cwd, name) scope already has a profile — callers (the
 *  router) turn that into a 400. */
export function createAgentProfile(input: CreateAgentProfileRequest): AgentProfile {
	const db = getDb();
	if (findByScopeAndName(input.cwd, input.name)) {
		throw new Error(`a profile named "${input.name}" already exists in this scope`);
	}
	const now = nowIso();
	const profileId = `ap_${id().toLowerCase()}`;
	const spec = specFromCreate(input);
	db.prepare<unknown, [string, string, string | null, string | null, number, string, string, string]>(
		`INSERT INTO agent_profiles (id, name, cwd, description, spec_version, spec_json, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(profileId, input.name, input.cwd ?? null, input.description ?? null, 1, JSON.stringify(spec), now, now);
	const out = getAgentProfile(profileId);
	if (!out) throw new Error("createAgentProfile failed");
	return out;
}

/** Throws when `profileId` is unknown or the renamed (cwd, name) scope
 *  collides with another profile — callers turn either into a 400/404. */
export function updateAgentProfile(profileId: string, patch: UpdateAgentProfileRequest): AgentProfile {
	const db = getDb();
	const existingRow = db.query<Row, [string]>(`SELECT ${SELECT_COLUMNS} FROM agent_profiles WHERE id = ?`).get(profileId) as
		| Row
		| null;
	if (!existingRow) throw new Error(`unknown agent profile: ${profileId}`);
	const existing = rowToProfile(existingRow);

	const newName = patch.name ?? existing.name;
	if (patch.name !== undefined && findByScopeAndName(existing.cwd, newName, profileId)) {
		throw new Error(`a profile named "${newName}" already exists in this scope`);
	}
	const newDescription = patch.description !== undefined ? (patch.description ?? undefined) : existing.description;

	const spec: ProfileSpec = {};
	const newModel = patch.model !== undefined ? (patch.model ?? undefined) : existing.model;
	if (newModel) spec.model = newModel;
	const newThinking = patch.thinking !== undefined ? (patch.thinking ?? undefined) : existing.thinking;
	if (newThinking !== undefined) spec.thinking = newThinking;
	const newPrelude = patch.prelude !== undefined ? (patch.prelude ?? undefined) : existing.prelude;
	if (newPrelude !== undefined) spec.prelude = newPrelude;
	const newTools = patch.tools !== undefined ? (patch.tools ?? undefined) : existing.tools;
	if (newTools) spec.tools = newTools;
	const newSubagents = patch.subagents !== undefined ? (patch.subagents ?? undefined) : existing.subagents;
	if (newSubagents) spec.subagents = newSubagents;
	const newPermissions = patch.permissions !== undefined ? (patch.permissions ?? undefined) : existing.permissions;
	if (newPermissions) spec.permissions = newPermissions;

	const now = nowIso();
	db.prepare<unknown, [string, string | null, number, string, string, string]>(
		`UPDATE agent_profiles SET name = ?, description = ?, spec_version = ?, spec_json = ?, updated_at = ? WHERE id = ?`,
	).run(newName, newDescription ?? null, 1, JSON.stringify(spec), now, profileId);

	const out = getAgentProfile(profileId);
	if (!out) throw new Error("updateAgentProfile failed");
	return out;
}

/** Idempotent. Does not touch sessions that already recorded this profile's
 *  `{id, name}` snapshot — only clears `workspace_preferences.default_profile_id`
 *  references, per the approved contract. */
export function deleteAgentProfile(profileId: string): void {
	const db = getDb();
	db.prepare<unknown, [string]>("DELETE FROM agent_profiles WHERE id = ?").run(profileId);
	db.prepare<unknown, [string]>(
		"UPDATE workspace_preferences SET default_profile_id = NULL WHERE default_profile_id = ?",
	).run(profileId);
}
