import {
	memo,
	useMemo,
	type AnchorHTMLAttributes,
	type HTMLAttributes,
	type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "./utils";
import { CopyButton } from "./CopyButton";
import { highlightToHtml } from "./code";

interface Props {
	children: string;
	className?: string;
	streaming?: boolean;
}

/**
 * react-markdown passes the source hast node to every component override.
 * It is never a DOM attribute, so each override destructures it away before
 * spreading the rest onto an element.
 */
interface HastNodeProp {
	node?: unknown;
}

/**
 * Markdown renderer for chat, KB documents and every other prose surface.
 *
 * Highlighting is deliberately NOT a rehype plugin. `rehype-highlight` with
 * `detect: true` auto-detected the language of every unlabelled fenced block
 * — the dominant shape in agent output — which cost 0.4-5 s of blocked main
 * thread for a single message (see `lib/code.tsx` for the measurements) and
 * was re-paid on every streamed update of that message. Instead the `code`
 * renderer below highlights only labelled blocks, through the shared capped
 * `highlightToHtml`, and skips highlighting entirely while the message is
 * still streaming: a growing block would be re-highlighted on every flush
 * and its colours are about to be replaced anyway.
 */
export const Markdown = memo(function Markdown({ children, className, streaming }: Props) {
	const components = useMemo(
		() => markdownComponents(streaming === true),
		[streaming],
	);
	return (
		<div className={cn("markdown text-sm", streaming && "cursor-blink", className)}>
			<ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
				{children}
			</ReactMarkdown>
		</div>
	);
});

/**
 * Component overrides for a `ReactMarkdown` instance. Rebuilt only when the
 * streaming flag flips, so the object identity stays stable across the
 * updates of a single turn.
 *
 * Exported for surfaces that need their own `ReactMarkdown` options (KB
 * documents add `urlTransform` and a vault-aware anchor) but must keep the
 * same rendering and the same highlighting budget.
 */
export function markdownComponents(streaming: boolean, overrides?: Components): Components {
	return {
		pre: CopyablePre,
		a: ExternalAnchor,
		code: (props) => <MarkdownCode {...props} streaming={streaming} />,
		...overrides,
	};
}

/**
 * Fenced-code renderer. react-markdown tags a fenced block's `<code>` with
 * `language-<name>`; inline code and unlabelled fences arrive without it and
 * fall through to the plain path untouched (inline code must keep its
 * `.markdown code:not(pre code)` chip styling).
 *
 * `node` is react-markdown's hast node: it must be destructured away or React
 * 19 serializes it into a literal `node="[object Object]"` DOM attribute.
 */
function MarkdownCode({
	className,
	children,
	streaming,
	node: _node,
	...rest
}: HastNodeProp & HTMLAttributes<HTMLElement> & { children?: ReactNode; streaming: boolean }) {
	const language = /\blanguage-([\w+#-]+)/.exec(className ?? "")?.[1];
	// react-markdown normally hands a fenced block's text over as a single
	// string, but a plugin that splits text nodes can turn it into an array.
	// Anything that is not pure text (a nested element) is left alone.
	const source = !streaming && language ? plainText(children) : undefined;
	const html = source === undefined ? null : highlightToHtml(source, language);

	if (html === null) {
		return (
			<code {...rest} className={className}>
				{children}
			</code>
		);
	}
	return (
		<code
			{...rest}
			className={cn(className, "hljs")}
			// hljs.highlight returns sanitized HTML keyed to its own class names.
			// eslint-disable-next-line react/no-danger
			dangerouslySetInnerHTML={{ __html: html }}
		/>
	);
}

/**
 * Concatenate a `ReactNode` that is expected to be pure text, or `undefined`
 * when it holds anything else. Used to decide whether a fenced block's body
 * can be handed to the highlighter as a raw string.
 */
function plainText(node: ReactNode): string | undefined {
	if (typeof node === "string") return node;
	if (typeof node === "number") return String(node);
	if (!Array.isArray(node)) return undefined;
	let out = "";
	for (const child of node) {
		const text = plainText(child);
		if (text === undefined) return undefined;
		out += text;
	}
	return out;
}

/**
 * Override for the markdown `<pre>` block.
 *
 * react-markdown passes the original `<code>` element as `children`; we keep
 * it intact so the `MarkdownCode` highlighting survives, and just add a
 * `group relative` wrapper plus the overlaid `<CopyButton>`. The wrapper has
 * no padding/border so the `.markdown pre` margin still collapses correctly
 * with surrounding paragraphs and lists.
 */
function CopyablePre({
	children,
	node: _node,
	...rest
}: HastNodeProp & HTMLAttributes<HTMLPreElement> & { children?: ReactNode }) {
	return (
		<div className="group relative">
			<pre {...rest}>{children}</pre>
			<CopyButton />
		</div>
	);
}

/**
 * Open external URLs in a new tab so clicking a link inside chat / inspector
 * markdown doesn't blow away the deck session. In-app links (relative paths,
 * anchors, custom schemes the surrounding view handles) fall through with
 * default behavior.
 */
function ExternalAnchor({
	href,
	children,
	node: _node,
	...rest
}: HastNodeProp & AnchorHTMLAttributes<HTMLAnchorElement>) {
	const external = typeof href === "string" && /^(https?:|mailto:)/i.test(href);
	return (
		<a
			{...rest}
			href={href}
			{...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
		>
			{children}
		</a>
	);
}
