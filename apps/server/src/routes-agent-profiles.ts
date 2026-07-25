/**
 * AgentProfile REST surface (T-43/T-115). Mounted at `/api/agent-profiles*`.
 *
 *   GET    /agent-profiles?cwd=       global profiles + cwd's workspace profiles (globals only when cwd is absent)
 *   POST   /agent-profiles            create
 *   PATCH  /agent-profiles/:id        partial update — `null` clears a field, omitted leaves it
 *   DELETE /agent-profiles/:id
 *
 * Phase 2 (T-117): `permissions` and `subagents.{disabledAgents,agentModelOverrides}`
 * are accepted and validated here; at launch they map to SDK setting paths applied on
 * the session's isolated `Settings` instance (kb://projects/omp-deck/agent-profile-contract.md).
 */

import * as path from "node:path";
import { Hono } from "hono";
import { BUILTIN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import type {
	AgentProfilePermissions,
	AgentProfileSubagents,
	AgentProfileTools,
	CreateAgentProfileRequest,
	ListAgentProfilesResponse,
	ListBuiltinToolsResponse,
	ModelRef,
	UpdateAgentProfileRequest,
} from "@omp-deck/protocol";

import type { AgentBridge } from "./bridge/types.ts";
import { createAgentProfile, deleteAgentProfile, getAgentProfile, listAgentProfiles, updateAgentProfile } from "./db/agent-profiles.ts";
import { getModelCatalogOverlay } from "./model-catalog-overlay.ts";
import { logger } from "./log.ts";

const log = logger("routes:agent-profiles");

const MAX_NAME_LENGTH = 64;
const MAX_PRELUDE_BYTES = 32 * 1024;

export function buildAgentProfilesRouter(bridge: AgentBridge): Hono {
	const app = new Hono();

	app.get("/agent-profiles", (c) => {
		const cwd = c.req.query("cwd")?.trim();
		const resp: ListAgentProfilesResponse = { profiles: listAgentProfiles(cwd || undefined) };
		return c.json(resp);
	});

	// Builtin-tool roster for the profile editor's tools multi-select (T-116).
	// Sourced from the SDK, not hand-maintained here, so it stays correct
	// across SDK version bumps. Registered as a literal path — doesn't
	// collide with the `/agent-profiles/:id` PATCH/DELETE param routes below.
	app.get("/agent-profiles/builtin-tools", (c) => {
		const resp: ListBuiltinToolsResponse = { tools: [...BUILTIN_TOOL_NAMES] };
		return c.json(resp);
	});

	app.post("/agent-profiles", async (c) => {
		let body: CreateAgentProfileRequest;
		try {
			body = (await c.req.json()) as CreateAgentProfileRequest;
		} catch {
			return c.json({ error: "invalid json body" }, 400);
		}

		const shapeError = validateCreateShape(body);
		if (shapeError) return c.json({ error: shapeError }, 400);

		if (body.model) {
			const invalid = await validateModelRef(bridge, body.model);
			if (invalid) return c.json({ error: invalid }, 400);
		}

		try {
			const created = createAgentProfile(body);
			return c.json(created);
		} catch (err) {
			log.error("createAgentProfile failed", err);
			return c.json({ error: String(err) }, 400);
		}
	});

	app.patch("/agent-profiles/:id", async (c) => {
		const id = c.req.param("id");
		if (!getAgentProfile(id)) return c.json({ error: `unknown agent profile: ${id}` }, 404);

		let body: UpdateAgentProfileRequest;
		try {
			body = (await c.req.json()) as UpdateAgentProfileRequest;
		} catch {
			return c.json({ error: "invalid json body" }, 400);
		}

		const shapeError = validateUpdateShape(body);
		if (shapeError) return c.json({ error: shapeError }, 400);

		if (body.model) {
			const invalid = await validateModelRef(bridge, body.model);
			if (invalid) return c.json({ error: invalid }, 400);
		}

		try {
			const updated = updateAgentProfile(id, body);
			return c.json(updated);
		} catch (err) {
			log.error("updateAgentProfile failed", err);
			return c.json({ error: String(err) }, 400);
		}
	});

	app.delete("/agent-profiles/:id", (c) => {
		const id = c.req.param("id");
		if (!getAgentProfile(id)) return c.json({ error: `unknown agent profile: ${id}` }, 404);
		deleteAgentProfile(id);
		return c.json({ ok: true });
	});

	return app;
}

// ─── Validation helpers ───────────────────────────────────────────────────────

function isModelRefShape(value: unknown): value is ModelRef {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as Record<string, unknown>).provider === "string" &&
		typeof (value as Record<string, unknown>).id === "string"
	);
}

function isToolsShape(value: unknown): value is AgentProfileTools {
	return (
		typeof value === "object" &&
		value !== null &&
		Array.isArray((value as AgentProfileTools).allow) &&
		(value as AgentProfileTools).allow.every((t) => typeof t === "string")
	);
}

/** Validates the `subagents` shape. Returns an error message, or `undefined`
 *  when valid. */
function validateSubagentsShape(subagents: AgentProfileSubagents): string | undefined {
	if (subagents.spawns !== undefined && typeof subagents.spawns !== "string") {
		return "subagents.spawns must be a string";
	}
	if (
		subagents.disabledAgents !== undefined &&
		(!Array.isArray(subagents.disabledAgents) || !subagents.disabledAgents.every((a) => typeof a === "string"))
	) {
		return "subagents.disabledAgents must be an array of strings";
	}
	if (subagents.agentModelOverrides !== undefined) {
		const o = subagents.agentModelOverrides;
		if (typeof o !== "object" || o === null || Array.isArray(o) || !Object.values(o).every((v) => typeof v === "string")) {
			return "subagents.agentModelOverrides must be a record of agent name to model selector strings";
		}
	}
	return undefined;
}

const APPROVAL_MODES: Record<string, true> = { "always-ask": true, write: true, yolo: true };
const APPROVAL_POLICIES: Record<string, true> = { allow: true, prompt: true, deny: true };

/** Validates the `permissions` shape (T-117). Returns an error message, or
 *  `undefined` when valid. */
function validatePermissionsShape(permissions: AgentProfilePermissions): string | undefined {
	if (typeof permissions !== "object" || permissions === null || Array.isArray(permissions)) {
		return "permissions must be an object";
	}
	if (permissions.approvalMode !== undefined && APPROVAL_MODES[permissions.approvalMode] !== true) {
		return "permissions.approvalMode must be one of: always-ask, write, yolo";
	}
	if (permissions.toolApproval !== undefined) {
		const t = permissions.toolApproval;
		if (
			typeof t !== "object" ||
			t === null ||
			Array.isArray(t) ||
			!Object.values(t).every((v) => typeof v === "string" && APPROVAL_POLICIES[v] === true)
		) {
			return "permissions.toolApproval must be a record of tool name to allow | prompt | deny";
		}
	}
	return undefined;
}

function validateCreateShape(body: CreateAgentProfileRequest): string | undefined {
	if (typeof body !== "object" || body === null || Array.isArray(body)) return "invalid request body";
	if (typeof body.name !== "string" || body.name.trim().length === 0) return "name is required";
	if (body.name.length > MAX_NAME_LENGTH) return `name must be ${MAX_NAME_LENGTH} characters or fewer`;

	if (body.cwd !== undefined) {
		if (typeof body.cwd !== "string" || !path.isAbsolute(body.cwd)) return "cwd must be an absolute path";
	}
	if (body.description !== undefined && typeof body.description !== "string") return "description must be a string";

	if (body.model !== undefined && !isModelRefShape(body.model)) return "model must be {provider, id}";
	if (body.thinking !== undefined && typeof body.thinking !== "string") return "thinking must be a string";

	if (body.prelude !== undefined) {
		if (typeof body.prelude !== "string") return "prelude must be a string";
		if (Buffer.byteLength(body.prelude, "utf8") > MAX_PRELUDE_BYTES) return "prelude must be 32KiB or smaller";
	}

	if (body.tools !== undefined) {
		if (!isToolsShape(body.tools)) return "tools.allow must be an array of strings";
		if (body.tools.allow.length === 0) return "tools.allow must not be empty";
	}

	if (body.subagents !== undefined) {
		if (typeof body.subagents !== "object" || body.subagents === null || Array.isArray(body.subagents)) {
			return "subagents must be an object";
		}
		const err = validateSubagentsShape(body.subagents);
		if (err) return err;
	}

	if (body.permissions !== undefined) {
		const err = validatePermissionsShape(body.permissions);
		if (err) return err;
	}

	return undefined;
}

function validateUpdateShape(body: UpdateAgentProfileRequest): string | undefined {
	if (typeof body !== "object" || body === null || Array.isArray(body)) return "invalid request body";
	if (body.name !== undefined) {
		if (typeof body.name !== "string" || body.name.trim().length === 0) return "name must be a non-empty string";
		if (body.name.length > MAX_NAME_LENGTH) return `name must be ${MAX_NAME_LENGTH} characters or fewer`;
	}
	if (body.description !== undefined && body.description !== null && typeof body.description !== "string") {
		return "description must be a string or null";
	}

	if (body.model !== undefined && body.model !== null && !isModelRefShape(body.model)) {
		return "model must be null or {provider, id}";
	}
	if (body.thinking !== undefined && body.thinking !== null && typeof body.thinking !== "string") {
		return "thinking must be a string or null";
	}

	if (body.prelude !== undefined && body.prelude !== null) {
		if (typeof body.prelude !== "string") return "prelude must be a string or null";
		if (Buffer.byteLength(body.prelude, "utf8") > MAX_PRELUDE_BYTES) return "prelude must be 32KiB or smaller";
	}

	if (body.tools !== undefined && body.tools !== null) {
		if (!isToolsShape(body.tools)) return "tools must be null or {allow: string[]}";
		if (body.tools.allow.length === 0) return "tools.allow must not be empty";
	}

	if (body.subagents !== undefined && body.subagents !== null) {
		if (typeof body.subagents !== "object" || Array.isArray(body.subagents)) return "subagents must be null or an object";
		const err = validateSubagentsShape(body.subagents);
		if (err) return err;
	}

	if (body.permissions !== undefined && body.permissions !== null) {
		const err = validatePermissionsShape(body.permissions);
		if (err) return err;
	}

	return undefined;
}

/**
 * Validate a `ModelRef` against the bridge's live model catalog. Mirrors
 * `routes.ts`'s and `routes-auto-work.ts`'s private `validateModelRef` —
 * duplicated rather than imported since neither is exported and this module
 * owns its own small set of private helpers per the repo's convention.
 */
async function validateModelRef(bridge: AgentBridge, ref: ModelRef): Promise<string | undefined> {
	const models = await bridge.listModels();
	const match = models.find((m) => m.provider === ref.provider && m.id === ref.id);
	if (match) {
		if (!match.isAvailable) return `no auth configured for ${ref.provider}/${ref.id}`;
		return undefined;
	}
	const shadowed = getModelCatalogOverlay()
		.listShadowed()
		.some((s) => s.provider === ref.provider && s.id === ref.id);
	if (shadowed) {
		return `unavailable: ${ref.provider}/${ref.id} (shadowed by catalog overlay)`;
	}
	return `unknown model: ${ref.provider}/${ref.id}`;
}
