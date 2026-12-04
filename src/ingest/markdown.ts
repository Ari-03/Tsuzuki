// The small markdown subset translations use, rendered as XHTML for the EPUB.

/** Escapes text for XML element content and attribute values. */
export function escapeXml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

// Each pass wraps an asterisk-free span, so tags from earlier passes are
// always enclosed whole and the output stays well-formed. Stray asterisks stay literal.
function inline(text: string): string {
	let out = escapeXml(text);
	for (;;) {
		const next = out
			.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, "<em>$1</em>")
			.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
		if (next === out) return out;
		out = next;
	}
}

/**
 * Renders `#` headings, paragraphs (lines joined by blank lines), `*italic*`,
 * `**bold**` and `---` rules as an XHTML body fragment. All text is escaped.
 */
export function markdownToXhtml(markdown: string): string {
	const blocks: string[] = [];
	let paragraph: string[] = [];
	const flush = () => {
		if (paragraph.length > 0) blocks.push(`<p>${inline(paragraph.join(" "))}</p>`);
		paragraph = [];
	};
	for (const raw of markdown.replace(/\r\n?/g, "\n").split("\n")) {
		const line = raw.trim();
		const heading = /^(#{1,6})\s+(.+)$/.exec(line);
		if (line === "") flush();
		else if (/^-{3,}$/.test(line)) {
			flush();
			blocks.push("<hr/>");
		} else if (heading?.[1] && heading[2]) {
			flush();
			const level = heading[1].length;
			blocks.push(`<h${level}>${inline(heading[2].replace(/\s+#+$/, ""))}</h${level}>`);
		} else paragraph.push(line);
	}
	flush();
	return blocks.join("\n");
}
