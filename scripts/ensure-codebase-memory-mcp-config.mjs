#!/usr/bin/env node
// postinstall hook. Seeds the bundled `codebase-memory-mcp` dependency's web
// UI config so the UI is enabled by default right after `npm install` /
// `bun install`, without requiring the deck server to have started yet.
//
// Mirrors apps/server/src/codebase-memory-mcp.ts#ensureCodebaseMemoryMcpUiConfig
// — duplicated here (plain JS, zero deps) because postinstall must run under
// a bare `node`, before TypeScript/Bun tooling is guaranteed to be on PATH.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const DEFAULT_UI_CONFIG = { ui_enabled: true, ui_port: 9749 };

try {
	const configPath = path.join(os.homedir(), ".cache", "codebase-memory-mcp", "config.json");
	if (!existsSync(configPath)) {
		mkdirSync(path.dirname(configPath), { recursive: true });
		writeFileSync(configPath, `${JSON.stringify(DEFAULT_UI_CONFIG, null, 2)}\n`);
	}
} catch (err) {
	// Best-effort seed — never fail `npm install`/`bun install` over it (e.g.
	// a read-only home directory). The server falls back to seeding this on
	// first run instead; see prepareCodebaseMemoryMcpRuntime().
	console.warn(`codebase-memory-mcp: could not seed default UI config: ${err}`);
}

// Force a clean exit — never fail the surrounding `npm install`/`bun install`
// over this best-effort seed, even if process teardown misbehaves.
process.exit(0);
