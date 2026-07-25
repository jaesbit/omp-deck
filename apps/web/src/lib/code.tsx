/**
 * Standalone syntax-highlighted code block, plus the single highlighting
 * policy the whole client shares (`highlightToHtml`).
 *
 * Everything that colours code — tool surfaces (`eval` cell, `bash` command,
 * `read` snippets) and fenced blocks inside markdown — funnels through
 * `highlightToHtml` so one budget governs the main-thread cost.
 *
 * Measured on this workstation (highlight.js 11, `common` bundle, 68-char
 * TypeScript lines):
 *
 * | input  | `hljs.highlight` | `hljs.highlightAuto` | html out |
 * | ------ | ---------------- | -------------------- | -------- |
 * | 4 KB   | 18 ms            | 206 ms               | 25 KB    |
 * | 32 KB  | 35 ms            | 548 ms               | 194 KB   |
 * | 64 KB  | 77 ms            | 791 ms               | 388 KB   |
 * | 256 KB | 262 ms           | 3190 ms              | 1.5 MB   |
 *
 * Two conclusions drive the policy below:
 *
 * 1. Auto-detection is 10-20x the cost of highlighting a known language
 *    (it runs every registered grammar and keeps the best score), and it is
 *    exactly what unlabelled fenced blocks — the most common shape in agent
 *    output — used to hit. It is gone: no language, no colour.
 * 2. Cost and generated DOM both scale with input, so highlighting is capped
 *    at `MAX_HIGHLIGHT_CHARS`. Above it the text still renders, just plain.
 *
 * Theme classes (`.hljs`, `.hljs-keyword`, etc.) come from the
 * `highlight.js/styles/atom-one-light.css` import in `styles.css`.
 */

import { useMemo } from "react";
import hljs from "highlight.js/lib/common";
import { cn } from "./utils";
import { CopyButton } from "./CopyButton";

/**
 * Cap on the input size we'll pass through highlight.js — ~35 ms of main
 * thread at the limit, and ~200 KB of generated markup. Above this the blob
 * is almost always a log or a data dump rather than code worth colouring.
 */
export const MAX_HIGHLIGHT_CHARS = 32 * 1024;

/**
 * Highlight `text` as `language`, or return `null` when the client's budget
 * says not to: no/unknown language, oversized input, binary content, or a
 * grammar error. `null` means "render this as plain text" — never a silent
 * drop of content.
 */
export function highlightToHtml(text: string, language: string | undefined): string | null {
	if (!text || !language) return null;
	if (text.length > MAX_HIGHLIGHT_CHARS) return null;
	if (looksBinary(text)) return null;
	const lang = normalizeLang(language);
	if (!hljs.getLanguage(lang)) return null;
	try {
		return hljs.highlight(text, { language: lang, ignoreIllegals: true }).value;
	} catch {
		return null;
	}
}

/**
 * Sniff for binary content by checking for NUL bytes in the first 1 KB.
 * Cheap, correct for text vs. compiled artifacts; mis-classifies UTF-16
 * (rare in tool outputs) but the consequence is just falling back to a
 * plain pre, which is the safe default.
 */
function looksBinary(s: string): boolean {
	const limit = Math.min(s.length, 1024);
	for (let i = 0; i < limit; i++) {
		if (s.charCodeAt(i) === 0) return true;
	}
	return false;
}

interface Props {
	code: string;
	language?: string;
	className?: string;
	/** Strip a single common-leading indent before highlighting (handy for templates). */
	dedent?: boolean;
}

export function CodeBlock({ code, language, className, dedent }: Props) {
	const text = dedent ? stripCommonIndent(code) : code;
	const html = useMemo(() => highlightToHtml(text, language), [text, language]);

	const preClass = cn(
		"max-h-72 overflow-auto border-y border-line bg-paper-code px-4 py-3 font-mono text-2xs leading-relaxed",
		className,
	);

	// Binary payloads are the one case where the raw text is not worth
	// painting into the DOM at all — it would be megabytes of replacement
	// characters. Everything else falls back to plain text, never a stub.
	if (looksBinary(text)) {
		return (
			<div className="group relative">
				<pre className={preClass}>
					<div className="mb-1 select-none text-ink-3">
						{`Binary content (${text.length.toLocaleString()} bytes) — not rendered`}
					</div>
					<code>[binary]</code>
				</pre>
				<CopyButton text={text} />
			</div>
		);
	}

	if (html === null) {
		return (
			<div className="group relative">
				<pre className={preClass}>
					<code>{text}</code>
				</pre>
				<CopyButton text={text} />
			</div>
		);
	}

	return (
		<div className="group relative">
			<pre className={preClass}>
				<code
					className={cn("hljs", `language-${normalizeLang(language ?? "")}`)}
					// hljs.highlight returns sanitized HTML keyed to its own class names.
					// eslint-disable-next-line react/no-danger
					dangerouslySetInnerHTML={{ __html: html }}
				/>
			</pre>
			<CopyButton text={text} />
		</div>
	);
}

/**
 * Render JSON-shaped text with syntax highlighting; fall back to a plain
 * monospace block when the input doesn't parse as JSON. Use for tool surfaces
 * (Bash stdout, Eval output, generic Browser/Task results) where the payload
 * is *often* JSON but not guaranteed and we don't want to mangle plain text.
 *
 * The heuristic is intentionally cheap: cheapest test first (first non-space
 * char must be `{` or `[`), then a single `JSON.parse`. The `try/catch`
 * swallows partial streams and JS-object literals that look JSON-ish but
 * aren't ({a: 1} with unquoted keys, trailing commas, etc.).
 *
 * Above `MAX_HIGHLIGHT_CHARS` the re-indent is skipped too: it cannot be
 * highlighted anyway, and pretty-printing inflates a megabyte-scale payload
 * by ~70% for nothing.
 */
export function MaybeJsonBlock({ text, className }: { text: string; className?: string }) {
	// Size first: `trimStart` on a multi-megabyte log allocates a second copy
	// of it just to read one character.
	if (text.length > MAX_HIGHLIGHT_CHARS) {
		return <PlainBlock text={text} className={className} />;
	}
	const first = text.trimStart().charAt(0);
	if (first !== "{" && first !== "[") {
		return <PlainBlock text={text} className={className} />;
	}
	try {
		const pretty = JSON.stringify(JSON.parse(text), null, 2);
		return <CodeBlock code={pretty} language="json" className={className} />;
	} catch {
		return <PlainBlock text={text} className={className} />;
	}
}

/**
 * Plain monospace block — visual match for `Pre` in `tools/shared.tsx`,
 * inlined here to keep `lib/` free of dependencies on `components/`.
 */
export function PlainBlock({ text, className }: { text: string; className?: string }) {
	return (
		<div className="group relative">
			<pre
				className={cn(
					"max-h-72 overflow-auto whitespace-pre-wrap break-words bg-paper-code border-y border-line px-4 py-3 font-mono text-2xs leading-relaxed text-ink",
					className,
				)}
			>
				{text}
			</pre>
			<CopyButton text={text} />
		</div>
	);
}

/** Detect language from a file path, returning `undefined` if unknown. */
export function detectLangFromPath(p: string | undefined): string | undefined {
	if (!p) return undefined;
	const m = /\.([A-Za-z0-9]+)(?:[?#].*)?$/.exec(p);
	if (!m || !m[1]) return undefined;
	const ext = m[1].toLowerCase();
	return EXT_TO_LANG[ext];
}

const EXT_TO_LANG: Record<string, string> = {
	ts: "typescript",
	tsx: "typescript",
	mts: "typescript",
	js: "javascript",
	jsx: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	py: "python",
	rs: "rust",
	go: "go",
	rb: "ruby",
	java: "java",
	kt: "kotlin",
	swift: "swift",
	c: "c",
	h: "c",
	cpp: "cpp",
	cc: "cpp",
	hpp: "cpp",
	hxx: "cpp",
	cs: "csharp",
	json: "json",
	yaml: "yaml",
	yml: "yaml",
	toml: "ini",
	ini: "ini",
	md: "markdown",
	markdown: "markdown",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	fish: "bash",
	ps1: "powershell",
	sql: "sql",
	html: "xml",
	xml: "xml",
	svg: "xml",
	css: "css",
	scss: "scss",
	less: "less",
	lua: "lua",
	r: "r",
	dockerfile: "dockerfile",
};

function normalizeLang(lang: string): string {
	const lower = lang.toLowerCase();
	if (lower === "py") return "python";
	if (lower === "js") return "javascript";
	if (lower === "ts") return "typescript";
	if (lower === "rs") return "rust";
	if (lower === "yml") return "yaml";
	if (lower === "shell" || lower === "sh") return "bash";
	if (lower === "ps" || lower === "ps1") return "powershell";
	return lower;
}

function stripCommonIndent(s: string): string {
	const lines = s.split(/\r?\n/);
	let min = Infinity;
	for (const line of lines) {
		if (line.trim().length === 0) continue;
		const m = /^(\s*)/.exec(line);
		const indent = m?.[1]?.length ?? 0;
		if (indent < min) min = indent;
	}
	if (!Number.isFinite(min) || min === 0) return s;
	return lines.map((l) => l.slice(min)).join("\n");
}
