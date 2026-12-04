// Reads the numbers back out of an eval report. The report is the markdown
// file the eval writes (src/translate/eval.ts, `renderReport`); its cost table
// is the only place the measured cost per chapter and the projection exist, so
// the eval page lifts them out to show above the report.

/** The cost section of an eval report, as numbers. Null where the report has "–". */
export type EvalFacts = {
	/** How many held-out chapters were measured. */
	chapters: number;
	/** "claude-api · claude-sonnet-5-5", as the report names the models. */
	models: string | null;
	measuredUsd: number | null;
	perChapterUsd: number | null;
	per1kUsd: number | null;
	cacheShare: number | null;
	leftChapters: number | null;
	projectedUsd: number | null;
};

const COST_HEADING = "## Cost";

// The cells of the cost table, by their first column.
function costCells(markdown: string): Map<string, string> {
	const cells = new Map<string, string>();
	for (const line of costSection(markdown)?.text.split("\n") ?? []) {
		const match = /^\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|$/.exec(line.trim());
		if (match?.[1] && match[2] !== undefined) cells.set(match[1], match[2]);
	}
	return cells;
}

// The "## Cost" section: from its heading to the next "## " heading.
function costSection(markdown: string): { start: number; end: number; text: string } | null {
	const start = markdown.indexOf(`\n${COST_HEADING}\n`);
	if (start < 0) return null;
	const next = markdown.indexOf("\n## ", start + COST_HEADING.length + 1);
	const end = next < 0 ? markdown.length : next;
	return { start, end, text: markdown.slice(start, end) };
}

// "$0.0360" → 0.036; "–" or anything else → null.
const dollars = (text: string | undefined) => {
	const match = /^\$(\d+(?:\.\d+)?)/.exec(text ?? "");
	return match?.[1] ? Number(match[1]) : null;
};

const leadingNumber = (text: string | undefined) => {
	const match = /^(\d[\d,]*)/.exec(text ?? "");
	return match?.[1] ? Number(match[1].replaceAll(",", "")) : null;
};

/**
 * The cost facts of report `markdown`, or null when it has no cost table this
 * page can read (a report written by a different version of the eval).
 */
export function reportFacts(markdown: string): EvalFacts | null {
	const cells = costCells(markdown);
	const measured = cells.get("Measured");
	const chapters = /over (\d+) chapters?/.exec(measured ?? "")?.[1];
	if (measured === undefined || chapters === undefined) return null;
	const intro = /^(\d+) holdout chapters? · (.+)$/m.exec(markdown);
	const cache = /^(\d+)%$/.exec(cells.get("Cache hit share") ?? "")?.[1];
	return {
		chapters: Number(chapters),
		models: intro?.[2] && intro[2] !== "none" ? intro[2] : null,
		measuredUsd: dollars(measured),
		perChapterUsd: dollars(cells.get("Per chapter")),
		per1kUsd: dollars(cells.get("Per 1,000 source characters")),
		cacheShare: cache === undefined ? null : Number(cache) / 100,
		leftChapters: leadingNumber(cells.get("Left to translate")),
		projectedUsd: dollars(cells.get("Projected cost of the rest")),
	};
}

/**
 * The report without its title and opening line, which the page shows in its
 * own words, and without the cost section when `facts` already shows it.
 */
export function reportBody(markdown: string, facts: EvalFacts | null): string {
	// A leading newline lets the cost heading match at the very start too.
	const body = `\n${markdown.replace(/^\s*# [^\n]*\n+(?:\d+ holdout chapters?[^\n]*\n+)?/, "")}`;
	const section = facts === null ? null : costSection(body);
	return (section ? body.slice(0, section.start) + body.slice(section.end) : body).trim();
}
