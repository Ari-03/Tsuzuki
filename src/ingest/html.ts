// HTML and XHTML to plain chapter text, through linkedom.

import { parseHTML } from "linkedom";

// linkedom types its document as `any` under our lib settings, so we describe
// the few DOM members we read.
type DomNode = {
	nodeType: number;
	nodeName: string;
	textContent: string | null;
	childNodes: Iterable<DomNode>;
};
type DomDocument = DomNode & { querySelector(selectors: string): DomNode | null };

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

const BLOCK = new Set([
	"address",
	"article",
	"aside",
	"blockquote",
	"body",
	"dd",
	"div",
	"dl",
	"dt",
	"figcaption",
	"figure",
	"footer",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"header",
	"hr",
	"li",
	"main",
	"ol",
	"p",
	"pre",
	"section",
	"table",
	"td",
	"th",
	"tr",
	"ul",
]);

// Elements whose content never reaches the text. Images and media are dropped (deferred).
const DROP = new Set([
	"audio",
	"head",
	"iframe",
	"img",
	"nav",
	"noscript",
	"object",
	"picture",
	"rp",
	"script",
	"style",
	"svg",
	"template",
	"title",
	"video",
]);

const collapse = (text: string) => text.replace(/[\t\n\f\r ]+/g, " ").trim();

const tagOf = (node: DomNode) => node.nodeName.toLowerCase();

/** Text of an inline subtree, with ruby written as `base[reading]`. */
function inlineText(node: DomNode): string {
	let out = "";
	for (const child of node.childNodes) {
		if (child.nodeType === TEXT_NODE) out += child.textContent ?? "";
		else if (child.nodeType !== ELEMENT_NODE || DROP.has(tagOf(child))) continue;
		else if (tagOf(child) === "ruby") out += rubyText(child);
		else if (tagOf(child) === "br") out += " ";
		else out += inlineText(child);
	}
	return out;
}

/** `<ruby>強<rt>きょう</rt>敵<rt>てき</rt></ruby>` becomes `強[きょう]敵[てき]`. */
function rubyText(ruby: DomNode): string {
	let out = "";
	let base = "";
	for (const child of ruby.childNodes) {
		if (child.nodeType === TEXT_NODE) base += child.textContent ?? "";
		else if (child.nodeType !== ELEMENT_NODE || DROP.has(tagOf(child))) continue;
		else if (tagOf(child) === "rt") {
			const reading = collapse(inlineText(child));
			out += reading ? `${base.trim()}[${reading}]` : base;
			base = "";
		} else base += inlineText(child);
	}
	return out + base;
}

/**
 * Converts an HTML or XHTML document (or fragment) to chapter text. Block
 * elements and `<br>`-separated runs become paragraphs joined by one blank
 * line; whitespace is collapsed; script, style, nav and media are dropped;
 * ruby becomes `base[reading]`. The title is the first h1-h3, else `<title>`.
 */
export function htmlToText(html: string): { title: string | null; text: string } {
	const { document }: { document: DomDocument } = parseHTML(html);
	const paragraphs: string[] = [];
	let run = "";
	const flush = () => {
		const paragraph = collapse(run);
		if (paragraph) paragraphs.push(paragraph);
		run = "";
	};
	const walk = (node: DomNode) => {
		for (const child of node.childNodes) {
			if (child.nodeType === TEXT_NODE) {
				run += child.textContent ?? "";
				continue;
			}
			if (child.nodeType !== ELEMENT_NODE) continue;
			const tag = tagOf(child);
			if (DROP.has(tag)) continue;
			if (tag === "br") flush();
			else if (tag === "ruby") run += rubyText(child);
			else if (BLOCK.has(tag)) {
				flush();
				walk(child);
				flush();
			} else walk(child);
		}
	};
	walk(document);
	flush();

	const heading = document.querySelector("h1, h2, h3");
	const headingTitle = heading ? collapse(inlineText(heading)) : "";
	const docTitle = collapse(document.querySelector("title")?.textContent ?? "");
	return { title: headingTitle || docTitle || null, text: paragraphs.join("\n\n") };
}
