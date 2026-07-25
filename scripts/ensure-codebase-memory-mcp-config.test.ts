import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// Exercises the actual `postinstall` lifecycle script under a bare `node`
// (no bun, no TS transform) with an isolated HOME, mirroring what
// `npm install -g omp-deck` / `bun install` runs — see T-136.

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "ensure-codebase-memory-mcp-config.mjs");

function runInstallHook(home: string): void {
	const result = Bun.spawnSync(["node", SCRIPT_PATH], { env: { ...process.env, HOME: home } });
	if (!result.success) {
		throw new Error(`postinstall script failed: ${result.stderr.toString()}`);
	}
}

describe("codebase-memory-mcp postinstall script (T-136)", () => {
	test("creates ~/.cache/codebase-memory-mcp/config.json with the default UI config", () => {
		const home = mkdtempSync(path.join(os.tmpdir(), "omp-deck-cmc-postinstall-"));
		try {
			const configPath = path.join(home, ".cache", "codebase-memory-mcp", "config.json");
			expect(existsSync(configPath)).toBeFalse();

			runInstallHook(home);

			expect(existsSync(configPath)).toBeTrue();
			expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({ ui_enabled: true, ui_port: 9749 });
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	test("does not clobber a config a user already customized", () => {
		const home = mkdtempSync(path.join(os.tmpdir(), "omp-deck-cmc-postinstall-"));
		try {
			const dir = path.join(home, ".cache", "codebase-memory-mcp");
			mkdirSync(dir, { recursive: true });
			writeFileSync(path.join(dir, "config.json"), JSON.stringify({ ui_enabled: false, ui_port: 4242 }));

			runInstallHook(home);

			expect(JSON.parse(readFileSync(path.join(dir, "config.json"), "utf8"))).toEqual({
				ui_enabled: false,
				ui_port: 4242,
			});
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});
