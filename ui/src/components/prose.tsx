// Untrusted chapter text shown as reading text: paragraphs from blank lines,
// React text nodes only, never HTML (DESIGN section 7, point 7).

/** Splits plain text into paragraphs on blank lines; single line breaks are kept inside one. */
export function paragraphs(text: string): string[] {
	return text
		.split(/\n\s*\n/)
		.map((paragraph) => paragraph.trim())
		.filter((paragraph) => paragraph !== "");
}

/**
 * Plain text as paragraphs in the reading face. `lang` picks the right glyphs
 * for source text (zh, ko, ja) and is "en" for translations.
 */
export function Prose({
	text,
	lang,
	className = "",
}: {
	text: string;
	lang: string;
	className?: string;
}) {
	return (
		<div
			lang={lang}
			className={`space-y-4 font-serif text-[1.0625rem] text-ink leading-[1.75] ${className}`}
		>
			{paragraphs(text).map((paragraph, i) => (
				// biome-ignore lint/suspicious/noArrayIndexKey: paragraphs are fixed text in fixed order
				<p key={i} className="whitespace-pre-line">
					{paragraph}
				</p>
			))}
		</div>
	);
}
