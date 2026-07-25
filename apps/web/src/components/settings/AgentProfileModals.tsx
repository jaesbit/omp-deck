import { useCallback, useEffect, useMemo, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import type { AgentProfile, CreateAgentProfileRequest, ModelInfo, UpdateAgentProfileRequest } from "@omp-deck/protocol";

import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { api } from "@/lib/api";
import { useModelCatalog } from "@/lib/model-catalog";
import { cn } from "@/lib/utils";

/**
 * "Agent profiles" management card (T-116) — one component, two hosts:
 * `ProjectConfigView` (scope: "workspace", scoped to one cwd) and a
 * `SettingsView` section (scope: "global"). New/Edit/Delete with a local
 * `refresh()` re-fetch, matching `ProjectConfigView`'s existing pattern.
 */
export function AgentProfilesCard({
	scope,
	cwd,
	defaultProfileId,
	onSetDefault,
}: {
	scope: "global" | "workspace";
	cwd?: string;
	/** Current `workspace_preferences.default_profile_id` (T-116). Workspace scope only. */
	defaultProfileId?: string;
	/** Persist the workspace default, `null` to clear. Omit to hide the control (global scope). */
	onSetDefault?: (profileId: string | null) => Promise<void>;
}) {
	const [profiles, setProfiles] = useState<AgentProfile[]>([]);
	/** Globals + this cwd's workspace profiles, as returned by the server
	 *  (T-116 default-select eligibility mirrors `POST /sessions`'s scope
	 *  check: global OR exactly this cwd). Superset of `profiles` for
	 *  workspace scope — the default picker may point at a global profile
	 *  even though the editable list below only shows this cwd's own. */
	const [eligibleForDefault, setEligibleForDefault] = useState<AgentProfile[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | undefined>();
	const [editing, setEditing] = useState<AgentProfile | "new" | undefined>();
	const [deleting, setDeleting] = useState<AgentProfile | undefined>();
	const [deleteError, setDeleteError] = useState<string | undefined>();
	const [defaultBusy, setDefaultBusy] = useState(false);

	const refresh = useCallback(async (): Promise<void> => {
		setLoading(true);
		try {
			const resp = await api.listAgentProfiles(scope === "workspace" ? cwd : undefined);
			setEligibleForDefault(resp.profiles);
			const filtered =
				scope === "workspace" ? resp.profiles.filter((p) => p.cwd === cwd) : resp.profiles.filter((p) => p.cwd === undefined);
			setProfiles(filtered);
			setError(undefined);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [scope, cwd]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	async function handleDelete(p: AgentProfile): Promise<void> {
		setDeleteError(undefined);
		try {
			await api.deleteAgentProfile(p.id);
			setDeleting(undefined);
			await refresh();
		} catch (e) {
			setDeleteError(e instanceof Error ? e.message : String(e));
		}
	}

	return (
		<div className="rounded-md border border-line bg-paper-2 p-4">
			<div className="mb-1 flex items-center justify-between">
				<h2 className="text-sm font-semibold text-ink">Agent profiles</h2>
				<Button variant="ghost" size="sm" onClick={() => setEditing("new")}>
					<Plus className="mr-1 h-3.5 w-3.5" />
					New
				</Button>
			</div>
			<p className="mb-3 text-xs text-ink-3">
				Named model/thinking/prelude/tools/subagents bundles, selectable when launching a session. Editing a profile
				never changes sessions already running.
			</p>
			{onSetDefault ? (
				<div className="mb-3 flex items-center gap-2">
					<div className="meta shrink-0">Default for new sessions</div>
					<select
						value={defaultProfileId ?? ""}
						disabled={defaultBusy || loading}
						onChange={(e) => {
							setDefaultBusy(true);
							void onSetDefault(e.target.value || null).finally(() => setDefaultBusy(false));
						}}
						className="field h-7 flex-1 px-2 text-xs"
					>
						<option value="">None</option>
						{eligibleForDefault.map((p) => (
							<option key={p.id} value={p.id}>
								{p.name}
								{p.cwd === undefined ? " (global)" : ""}
							</option>
						))}
					</select>
				</div>
			) : null}
			{error ? (
				<div className="mb-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 font-mono text-xs text-danger">
					{error}
				</div>
			) : null}
			{loading ? (
				<div className="py-4 text-center text-xs text-ink-3">Loading…</div>
			) : profiles.length === 0 ? (
				<div className="py-4 text-center text-xs text-ink-3">No profiles yet.</div>
			) : (
				<ul className="divide-y divide-line rounded-md border border-line">
					{profiles.map((p) => (
						<li key={p.id} className="flex items-center gap-2 px-3 py-2 text-sm">
							<div className="min-w-0 flex-1">
								<div className="truncate text-ink">{p.name}</div>
								{p.description ? <div className="truncate font-mono text-2xs text-ink-3">{p.description}</div> : null}
							</div>
							<Button variant="ghost" size="sm" onClick={() => setEditing(p)} title="Edit">
								<Pencil className="h-3.5 w-3.5" />
							</Button>
							<Button
								variant="ghost"
								size="sm"
								onClick={() => {
									setDeleteError(undefined);
									setDeleting(p);
								}}
								title="Delete"
							>
								<Trash2 className="h-3.5 w-3.5" />
							</Button>
						</li>
					))}
				</ul>
			)}
			{deleting ? (
				<div className="mt-3 rounded-md border border-danger/30 bg-danger/10 p-2 text-xs">
					<p className="mb-1.5 text-danger">
						Delete "{deleting.name}"? Sessions that used it keep their label; any workspace default pointing at it is
						cleared.
					</p>
					{deleteError ? <p className="mb-1 text-danger">{deleteError}</p> : null}
					<div className="flex gap-2">
						<button
							type="button"
							onClick={() => void handleDelete(deleting)}
							className="rounded bg-danger px-2 py-0.5 text-2xs font-medium text-white hover:bg-danger/90"
						>
							Delete
						</button>
						<button
							type="button"
							onClick={() => {
								setDeleting(undefined);
								setDeleteError(undefined);
							}}
							className="rounded border border-line px-2 py-0.5 text-2xs text-ink-3 hover:text-ink"
						>
							Cancel
						</button>
					</div>
				</div>
			) : null}
			<AgentProfileEditorModal
				target={editing}
				scope={scope}
				cwd={cwd}
				onClose={() => setEditing(undefined)}
				onSaved={() => {
					setEditing(undefined);
					void refresh();
				}}
			/>
		</div>
	);
}

const MAX_NAME_LENGTH = 64;
const MAX_PRELUDE_BYTES = 32 * 1024;

/**
 * Create/edit modal for one `AgentProfile`, styled after
 * `WorkspaceDefaultAgentModal`'s structure (`AgentPickerModals.tsx`),
 * extended per the approved UX contract: name + description, model picker,
 * thinking chips (only when the picked model has `thinkingLevels`), prelude
 * textarea with a byte counter, a builtin-tools multi-select fetched from
 * the server, and a spawns-policy input. Phase-2 fields (permissions,
 * subagents.disabledAgents/agentModelOverrides) don't render — out of scope.
 */
function AgentProfileEditorModal({
	target,
	scope,
	cwd,
	onClose,
	onSaved,
}: {
	target: AgentProfile | "new" | undefined;
	scope: "global" | "workspace";
	cwd?: string;
	onClose: () => void;
	onSaved: () => void;
}) {
	const open = target !== undefined;
	const isNew = target === "new";
	const existing = isNew ? undefined : target;

	const { loading: modelsLoading, error: modelsError, query, setQuery, grouped } = useModelCatalog(undefined, open);

	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [selectedModel, setSelectedModel] = useState<{ provider: string; id: string } | undefined>();
	const [selectedThinking, setSelectedThinking] = useState<string | undefined>();
	const [prelude, setPrelude] = useState("");
	const [toolsRestricted, setToolsRestricted] = useState(false);
	const [selectedTools, setSelectedTools] = useState<Set<string>>(new Set());
	const [builtinTools, setBuiltinTools] = useState<string[]>([]);
	const [spawnsText, setSpawnsText] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | undefined>();

	useEffect(() => {
		if (!open) return;
		setName(existing?.name ?? "");
		setDescription(existing?.description ?? "");
		setSelectedModel(existing?.model);
		setSelectedThinking(existing?.thinking);
		setPrelude(existing?.prelude ?? "");
		setToolsRestricted(existing?.tools !== undefined);
		setSelectedTools(new Set(existing?.tools?.allow ?? []));
		setSpawnsText(existing?.subagents?.spawns === "" ? "none" : (existing?.subagents?.spawns ?? ""));
		setError(undefined);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [open, target]);

	useEffect(() => {
		if (!open) return;
		api
			.listBuiltinTools()
			.then((res) => setBuiltinTools(res.tools))
			.catch(() => setBuiltinTools([]));
	}, [open]);

	// Full ModelInfo for the picked model, to know its thinkingLevels.
	const selectedModelInfo = useMemo<ModelInfo | undefined>(() => {
		if (!selectedModel) return undefined;
		for (const g of grouped) {
			const found = g.items.find((m) => m.provider === selectedModel.provider && m.id === selectedModel.id);
			if (found) return found;
		}
		return undefined;
	}, [selectedModel, grouped]);
	const thinkingLevels = selectedModelInfo?.thinkingLevels;

	const preludeBytes = useMemo(() => new TextEncoder().encode(prelude).length, [prelude]);
	const preludeTooLarge = preludeBytes > MAX_PRELUDE_BYTES;

	function toggleTool(name: string): void {
		setSelectedTools((prev) => {
			const next = new Set(prev);
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	}

	const trimmedName = name.trim();
	const nameValid = trimmedName.length > 0 && trimmedName.length <= MAX_NAME_LENGTH;
	const toolsValid = !toolsRestricted || selectedTools.size > 0;
	const canSave = nameValid && toolsValid && !preludeTooLarge && !busy;

	async function save(): Promise<void> {
		if (!canSave) return;
		setBusy(true);
		setError(undefined);
		try {
			const trimmedDescription = description.trim();
			const trimmedPrelude = prelude.trim();
			const trimmedSpawns = spawnsText.trim();
			const toolsPayload = toolsRestricted ? { allow: [...selectedTools] } : undefined;
			const subagentsPayload = trimmedSpawns ? { spawns: trimmedSpawns } : undefined;

			if (isNew) {
				const body: CreateAgentProfileRequest = {
					name: trimmedName,
					...(scope === "workspace" && cwd ? { cwd } : {}),
					...(trimmedDescription ? { description: trimmedDescription } : {}),
					...(selectedModel ? { model: selectedModel } : {}),
					...(selectedThinking ? { thinking: selectedThinking } : {}),
					...(trimmedPrelude ? { prelude: trimmedPrelude } : {}),
					...(toolsPayload ? { tools: toolsPayload } : {}),
					...(subagentsPayload ? { subagents: subagentsPayload } : {}),
				};
				await api.createAgentProfile(body);
			} else if (existing) {
				// Full-form editor — an emptied field means "clear it", so unlike a
				// partial PATCH UI, absence in the form maps to `null`, not omitted.
				const body: UpdateAgentProfileRequest = {
					name: trimmedName,
					description: trimmedDescription || null,
					model: selectedModel ?? null,
					thinking: selectedThinking ?? null,
					prelude: trimmedPrelude || null,
					tools: toolsPayload ?? null,
					subagents: subagentsPayload ?? null,
				};
				await api.updateAgentProfile(existing.id, body);
			}
			onSaved();
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	}

	return (
		<Modal open={open} onClose={onClose} widthClass="max-w-2xl">
			<div className="flex h-11 items-center gap-2 border-b border-line px-3">
				<div className="meta">{isNew ? "New agent profile" : `Edit — ${existing?.name}`}</div>
			</div>

			<div className="max-h-[70vh] overflow-y-auto px-4 py-3">
				<div className="mb-3 grid grid-cols-2 gap-3">
					<div>
						<div className="meta mb-1.5">Name</div>
						<input
							value={name}
							onChange={(e) => setName(e.target.value)}
							maxLength={MAX_NAME_LENGTH}
							className="field h-8 w-full px-2 text-sm"
							placeholder="Careful Reviewer"
						/>
					</div>
					<div>
						<div className="meta mb-1.5">Description (optional)</div>
						<input
							value={description}
							onChange={(e) => setDescription(e.target.value)}
							className="field h-8 w-full px-2 text-sm"
							placeholder="One line shown in pickers"
						/>
					</div>
				</div>

				<div className="mb-3">
					<div className="meta mb-1.5">Model</div>
					<input
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder="Filter by name, id, or provider — leave empty to use the launch-time default"
						className="field mb-2 h-8 w-full px-2 text-sm"
					/>
					{modelsError ? (
						<div className="mb-2 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 font-mono text-xs text-danger">
							{modelsError}
						</div>
					) : null}
					<div className="max-h-40 overflow-y-auto rounded-md border border-line">
						<button
							type="button"
							onClick={() => {
								setSelectedModel(undefined);
								setSelectedThinking(undefined);
							}}
							className={cn(
								"flex w-full items-center gap-2 border-b border-line px-3 py-2 text-left text-sm transition-colors",
								!selectedModel ? "bg-accent-soft/40 text-accent" : "text-ink-2 hover:bg-paper-3/60",
							)}
						>
							No model pin (falls through to workspace/SDK default)
						</button>
						{modelsLoading ? <div className="px-3 py-3 text-center text-xs text-ink-3">Loading…</div> : null}
						{grouped.map((g) => (
							<div key={g.provider}>
								<div className="border-b border-line bg-paper-2 px-3 py-1 font-mono text-2xs uppercase tracking-meta text-ink-3">
									{g.provider}
								</div>
								{g.items.map((m) => {
									const active = selectedModel?.provider === m.provider && selectedModel?.id === m.id;
									return (
										<button
											key={`${m.provider}/${m.id}`}
											type="button"
											onClick={() => {
												setSelectedModel({ provider: m.provider, id: m.id });
												if (!m.thinkingLevels?.length) setSelectedThinking(undefined);
											}}
											className={cn(
												"flex w-full items-center gap-2 border-b border-line px-3 py-2 text-left text-sm last:border-b-0 transition-colors",
												active ? "bg-accent-soft/40 text-accent" : "text-ink hover:bg-paper-3/60",
											)}
										>
											<span className="min-w-0 flex-1 truncate">{m.label}</span>
											<span className="shrink-0 font-mono text-2xs text-ink-3">{m.id}</span>
										</button>
									);
								})}
							</div>
						))}
					</div>
				</div>

				{thinkingLevels && thinkingLevels.length > 0 ? (
					<div className="mb-3">
						<div className="meta mb-1.5">Thinking</div>
						<div className="flex flex-wrap gap-1">
							<button
								type="button"
								onClick={() => setSelectedThinking(undefined)}
								className={cn(
									"rounded border px-2 py-0.5 font-mono text-2xs transition-colors",
									selectedThinking === undefined
										? "border-accent bg-accent-soft text-accent"
										: "border-line text-ink-3 hover:border-line-strong hover:text-ink-2",
								)}
							>
								default
							</button>
							<button
								type="button"
								onClick={() => setSelectedThinking("off")}
								className={cn(
									"rounded border px-2 py-0.5 font-mono text-2xs transition-colors",
									selectedThinking === "off"
										? "border-accent bg-accent-soft text-accent"
										: "border-line text-ink-3 hover:border-line-strong hover:text-ink-2",
								)}
							>
								off
							</button>
							{thinkingLevels.map((level) => (
								<button
									key={level}
									type="button"
									onClick={() => setSelectedThinking(level)}
									className={cn(
										"rounded border px-2 py-0.5 font-mono text-2xs transition-colors",
										selectedThinking === level
											? "border-accent bg-accent-soft text-accent"
											: "border-line text-ink-3 hover:border-line-strong hover:text-ink-2",
									)}
								>
									{level}
								</button>
							))}
						</div>
					</div>
				) : null}

				<div className="mb-3">
					<div className="mb-1.5 flex items-center justify-between">
						<div className="meta">Prelude (optional)</div>
						<span className={cn("font-mono text-2xs", preludeTooLarge ? "text-danger" : "text-ink-4")}>
							{(preludeBytes / 1024).toFixed(1)} / {(MAX_PRELUDE_BYTES / 1024).toFixed(0)} KB
						</span>
					</div>
					<textarea
						value={prelude}
						onChange={(e) => setPrelude(e.target.value)}
						rows={4}
						placeholder="Appended after the deck prelude, before the SDK defaults. Append-only — never replaces the base contract."
						className="field w-full resize-none px-2 py-1.5 text-sm"
					/>
				</div>

				<div className="mb-3">
					<label className="flex items-center gap-2 text-sm text-ink-2">
						<input
							type="checkbox"
							checked={toolsRestricted}
							onChange={(e) => setToolsRestricted(e.target.checked)}
							className="h-3.5 w-3.5"
						/>
						Restrict builtin tools (unchecked = all tools)
					</label>
					{toolsRestricted ? (
						<div className="mt-2 max-h-40 overflow-y-auto rounded-md border border-line p-2">
							<div className="grid grid-cols-3 gap-1">
								{builtinTools.map((t) => (
									<label key={t} className="flex items-center gap-1.5 font-mono text-2xs text-ink-2">
										<input type="checkbox" checked={selectedTools.has(t)} onChange={() => toggleTool(t)} className="h-3 w-3" />
										{t}
									</label>
								))}
							</div>
							{!toolsValid ? <p className="mt-1.5 text-2xs text-danger">Select at least one tool.</p> : null}
						</div>
					) : null}
				</div>

				<div className="mb-3">
					<div className="meta mb-1.5">Subagent spawn policy (optional)</div>
					<input
						value={spawnsText}
						onChange={(e) => setSpawnsText(e.target.value)}
						placeholder='Blank = launch-time default ("*"). Type "none" to forbid spawns, or a glob policy.'
						className="field h-8 w-full px-2 font-mono text-xs"
					/>
				</div>

				{error ? (
					<div className="mt-3 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 font-mono text-xs text-danger">
						{error}
					</div>
				) : null}
			</div>

			<div className="flex items-center justify-end gap-2 border-t border-line bg-paper-2/60 px-3 py-2">
				<button type="button" onClick={onClose} className="btn-ghost h-8 px-3 text-xs" disabled={busy}>
					Cancel
				</button>
				<button
					type="button"
					onClick={() => void save()}
					disabled={!canSave}
					className={cn("btn-primary h-8 px-3 text-xs", !canSave && "opacity-60")}
				>
					{busy ? "Saving…" : isNew ? "Create" : "Save"}
				</button>
			</div>
		</Modal>
	);
}
