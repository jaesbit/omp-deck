-- 025-agent-profiles.sql
--
-- AgentProfile persistence (T-43/T-115) — named, declarative chat profiles
-- applied at session creation. One row per profile; `cwd` NULL = global
-- scope, else workspace scope. Structured fields the routes validate
-- directly (name, cwd, description) live in real columns; the declarative
-- payload (model/thinking/prelude/tools/subagents/permissions) lives in
-- `spec_json` and is versioned by `spec_version`, following the routines
-- `spec_version`/`spec_yaml` precedent (003-routines-v1.sql).

CREATE TABLE IF NOT EXISTS agent_profiles (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    cwd          TEXT,
    description  TEXT,
    spec_version INTEGER NOT NULL DEFAULT 1,
    spec_json    TEXT NOT NULL DEFAULT '{}',
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_profiles_scope_name
    ON agent_profiles (COALESCE(cwd, ''), name);

-- ─── workspace_preferences: default profile pointer ───────────────────────
-- Additive column so a workspace can preselect a profile in the (future)
-- launch modal (see the approved contract's UX section). Not wired to any
-- REST endpoint yet in phase 1 — only cleared when its referenced profile
-- is deleted (see db/agent-profiles.ts's deleteAgentProfile).
ALTER TABLE workspace_preferences ADD COLUMN default_profile_id TEXT;
