/**
 * Tests for the AgentProfile session-creation plumbing added in `in-process.ts`
 * (T-115):
 *   - `buildSessionSystemPrompt`'s block ordering, now that it also carries
 *     an optional profile prelude between the deck prelude and the append.
 *   - the `agent_profile_applied` custom session-entry round trip that lets
 *     `InProcessSessionHandle.snapshot()` surface `SessionSnapshot.profile`
 *     even for a handle built directly via `attach()` (mirrors resume /
 *     reconnect — `resumeSession` never re-supplies a profile).
 *
 * Uses the same stub-session-through-`attach()` pattern as
 * `in-process-lifecycle.test.ts` / `in-process-handoff.test.ts`, but with a
 * REAL `SessionManager` (rooted at a temp dir, never the real home dir) so
 * `appendCustomEntry` / `getEntries` / on-disk reload are exercised for real.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import type { SessionSnapshot } from "@omp-deck/protocol";

import { buildSessionSystemPrompt, InProcessAgentBridge, type InProcessSessionHandle } from "./in-process.ts";

describe("buildSessionSystemPrompt — block ordering (T-115)", () => {
	test("prelude only, no profile prelude, no append", () => {
		expect(buildSessionSystemPrompt("DECK", undefined, undefined, ["DEFAULT"])).toEqual(["DECK", "DEFAULT"]);
	});

	test("orders [prelude, profilePrelude, append, ...defaults]", () => {
		expect(buildSessionSystemPrompt("DECK", "PROFILE", "APPEND", ["D1", "D2"])).toEqual([
			"DECK",
			"PROFILE",
			"APPEND",
			"D1",
			"D2",
		]);
	});

	test("an empty-string profile prelude is treated as absent (falsy), same as append today", () => {
		expect(buildSessionSystemPrompt("DECK", "", "APPEND", ["DEFAULT"])).toEqual(["DECK", "APPEND", "DEFAULT"]);
	});

	test("profile prelude without an append block", () => {
		expect(buildSessionSystemPrompt("DECK", "PROFILE", undefined, ["DEFAULT"])).toEqual(["DECK", "PROFILE", "DEFAULT"]);
	});
});

describe("InProcessSessionHandle.snapshot() — applied profile label (T-115)", () => {
	let tmpDir: string;
	let sessionDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-deck-agent-profile-session-"));
		sessionDir = path.join(tmpDir, "sessions");
		fs.mkdirSync(sessionDir, { recursive: true });
	});

	afterEach(() => {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	/** Minimal stub SDK session — `attach()` only reads a handful of loosely-typed
	 *  optional fields off it (see `in-process-lifecycle.test.ts`'s `StubSession`). */
	class StubSession {
		readonly sessionId = "sess-profile-test";
		readonly settings = { override: () => {} };
		subscribe(_listener: unknown): () => void {
			return () => {};
		}
		async dispose(): Promise<void> {}
		// `GoalModeBridge.getContext()` (called unconditionally by `snapshot()`)
		// reads this even when no goal was ever started.
		getGoalModeState(): undefined {
			return undefined;
		}
	}

	type AttachBridge = {
		attach(
			session: unknown,
			cwd: string,
			sessionManager: unknown,
			setToolUIContext: (uiBridge: unknown, hasUI: boolean) => void,
			hasUI: boolean,
		): Promise<InProcessSessionHandle>;
	};

	function getAttach(bridge: InProcessAgentBridge): AttachBridge["attach"] {
		// Test-only access to the bridge's private wiring seam (matches
		// in-process-lifecycle.test.ts / in-process-handoff.test.ts).
		const attachBridge = bridge as unknown as AttachBridge;
		return attachBridge.attach.bind(attachBridge);
	}

	async function buildHandle(sessionManager: SessionManager): Promise<InProcessSessionHandle> {
		const bridge = new InProcessAgentBridge({ idleTimeoutMs: 0 });
		const attach = getAttach(bridge);
		return attach(new StubSession(), "/tmp/project", sessionManager, () => {}, true);
	}

	test("snapshot().profile is absent when no profile was ever applied", async () => {
		const sessionManager = SessionManager.create("/tmp/project", sessionDir);
		const handle = await buildHandle(sessionManager);
		const snap = (await handle.snapshot()) as SessionSnapshot;
		expect(snap.profile).toBeUndefined();
	});

	test("snapshot().profile surfaces the most recently appended agent_profile_applied entry", async () => {
		const sessionManager = SessionManager.create("/tmp/project", sessionDir);
		sessionManager.appendCustomEntry("agent_profile_applied", { id: "ap_abc123", name: "Careful Reviewer" });
		const handle = await buildHandle(sessionManager);
		const snap = (await handle.snapshot()) as SessionSnapshot;
		expect(snap.profile).toEqual({ id: "ap_abc123", name: "Careful Reviewer" });
	});

	test("the label survives a reload from disk (simulating resume / process restart)", async () => {
		const original = SessionManager.create("/tmp/project", sessionDir);
		original.appendCustomEntry("agent_profile_applied", { id: "ap_persisted", name: "Persisted Profile" });
		await original.ensureOnDisk();
		const sessionFile = original.getSessionFile();
		expect(sessionFile).toBeDefined();

		const reopened = await SessionManager.open(sessionFile!);
		const handle = await buildHandle(reopened);
		const snap = (await handle.snapshot()) as SessionSnapshot;
		expect(snap.profile).toEqual({ id: "ap_persisted", name: "Persisted Profile" });
	});

	test("an unrelated custom entry type is ignored", async () => {
		const sessionManager = SessionManager.create("/tmp/project", sessionDir);
		sessionManager.appendCustomEntry("some_other_extension_marker", { id: "not-a-profile" });
		const handle = await buildHandle(sessionManager);
		const snap = (await handle.snapshot()) as SessionSnapshot;
		expect(snap.profile).toBeUndefined();
	});
});
