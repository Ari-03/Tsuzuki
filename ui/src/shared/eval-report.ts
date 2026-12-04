// The eval report as the eval page renders it. Its cost numbers arrive as data
// in the published record (`EvalFacts`) and the page shows them in its facts
// strip, so the body drops the heading, the opening line and the report's own
// cost section; each number appears on the page once.

/**
 * The report without its title, the opening line under it (holdout count and
 * models) and its `## Cost` section, which the page shows in its own words.
 */
export function reportBody(markdown: string): string {
	return markdown
		.replace(/^\s*# [^\n]*\n+(?:\d+ holdout chapters?[^\n]*\n+)?/, "")
		.replace(/^## Cost\n[\s\S]*?(?=^## |(?![\s\S]))/m, "")
		.trim();
}
