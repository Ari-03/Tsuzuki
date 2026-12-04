// Markdown the pipeline wrote (eval reports, the style guide), rendered with
// GitHub tables and raw HTML dropped, so model output can never become markup.

import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

// A wide table scrolls inside its own box instead of widening the page.
const COMPONENTS: Components = {
	table: ({ node: _node, ...props }) => (
		<div className="overflow-x-auto">
			<table {...props} />
		</div>
	),
};

/** Renders `text` as markdown. Raw HTML in it is skipped, not escaped into the page. */
export function Markdown({ text }: { text: string }) {
	return (
		<div className="space-y-3 font-serif text-ink leading-relaxed [&_a]:text-indigo [&_a]:underline [&_code]:rounded [&_code]:bg-sunk [&_code]:px-1 [&_code]:font-sans [&_code]:text-sm [&_h1]:text-2xl [&_h2]:mt-6 [&_h2]:text-xl [&_h3]:mt-4 [&_h3]:text-lg [&_li]:ml-5 [&_ol]:list-decimal [&_table]:w-full [&_table]:border-collapse [&_table]:font-sans [&_table]:text-sm [&_td]:border-rule [&_td]:border-t [&_td]:px-3 [&_td]:py-1.5 [&_th]:px-3 [&_th]:pb-1.5 [&_th]:text-left [&_th]:font-medium [&_th]:text-muted [&_ul]:list-disc">
			<ReactMarkdown remarkPlugins={[remarkGfm]} components={COMPONENTS} skipHtml>
				{text}
			</ReactMarkdown>
		</div>
	);
}
