/**
 * Tests for the markdown highlighting budget.
 *
 * The behaviour these lock down is a performance contract that was a real
 * hang: highlighting used to run highlight.js auto-detection over every
 * unlabelled fenced block, which cost hundreds of milliseconds to several
 * seconds of blocked main thread per render — repaid on every streamed
 * update of the same message. Rendering through `renderToString` keeps the
 * assertions on the actual emitted markup instead of an internal flag.
 */
import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import React from "react";

import { Markdown } from "./markdown";
import { MAX_HIGHLIGHT_CHARS } from "./code";

const TS_LINE = 'const value = compute({ alpha: 1 });\n';

function fence(lang: string, body: string): string {
	return "prefijo\n\n```" + lang + "\n" + body + "```\n";
}

function render(source: string, streaming?: boolean): string {
	return renderToString(
		React.createElement(Markdown, { children: source, streaming }),
	);
}

describe("Markdown code highlighting", () => {
	test("highlights a labelled fenced block", () => {
		const html = render(fence("ts", TS_LINE));
		expect(html).toContain("hljs");
		expect(html).toContain("hljs-keyword");
	});

	test("accepts language aliases", () => {
		expect(render(fence("typescript", TS_LINE))).toContain("hljs-keyword");
		expect(render(fence("py", "def f():\n    return 1\n"))).toContain("hljs-keyword");
	});

	test("leaves an unlabelled fenced block unhighlighted", () => {
		const html = render(fence("", TS_LINE));
		expect(html).not.toContain("hljs");
		expect(html).toContain("const value");
	});

	test("leaves an unknown language unhighlighted but intact", () => {
		const html = render(fence("not-a-language", TS_LINE));
		expect(html).not.toContain("hljs");
		expect(html).toContain("const value");
	});

	test("skips highlighting past the size cap, keeping the text", () => {
		const body = TS_LINE.repeat(Math.ceil((MAX_HIGHLIGHT_CHARS + 1024) / TS_LINE.length));
		expect(body.length).toBeGreaterThan(MAX_HIGHLIGHT_CHARS);
		const html = render(fence("ts", body));
		expect(html).not.toContain("hljs-keyword");
		expect(html).toContain("const value");
	});

	test("highlights right below the size cap", () => {
		const body = TS_LINE.repeat(Math.floor((MAX_HIGHLIGHT_CHARS - 2048) / TS_LINE.length));
		expect(body.length).toBeLessThan(MAX_HIGHLIGHT_CHARS);
		expect(render(fence("ts", body))).toContain("hljs-keyword");
	});

	test("skips highlighting while the message is still streaming", () => {
		const source = fence("ts", TS_LINE);
		expect(render(source, true)).not.toContain("hljs");
		expect(render(source, false)).toContain("hljs-keyword");
	});

	test("keeps inline code as a plain element", () => {
		const html = render("texto con `inline` dentro\n");
		expect(html).toContain("<code>inline</code>");
		expect(html).not.toContain("hljs");
	});

	test("renders a fenced block inside a pre with a copy button", () => {
		const html = render(fence("ts", TS_LINE));
		expect(html).toContain("<pre");
		expect(html).toContain("aria-label=\"Copy\"");
	});
});
