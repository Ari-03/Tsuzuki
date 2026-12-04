// Where a novel stands: chapter counts, spend, problem chapters, the last run and
// which engines are ready. `tsuzuki status` prints it; the web UI shows it.

import type { RunRecord, SpendRow, Store, Workspace } from "../core/store.ts";
import type { TranslationStatus } from "../core/types.ts";
import type { EngineProvider } from "../engines/engine.ts";
import { translateStart } from "../translate/index.ts";
import { type EngineReadiness, engineReport } from "./engines.ts";

/** Everything `status` reports; `--json` prints exactly this. */
export type StatusReport = {
	book: { title: string; sourceLang: string };
	chapters: {
		raw: number;
		human: number;
		alignedGroups: number;
		withNotes: number;
		/** Raw chapters translate works on by default. */
		translateRange: { from: number; to: number };
		/**
		 * Latest rows by status, `done` and `flagged` counting only released rows,
		 * in the translate range or not (U61).
		 * `setAside`: translated rows in the translate range that are not released
		 * (stale, or of a chapter blocked since); they are also `pending`, since
		 * translate runs them again. `needsAttention`: flagged and refused chapters
		 * in the translate range, the ones Redo or a refused retry acts on, so a
		 * translate step with nothing pending can still say "N need attention".
		 */
		translate: Record<TranslationStatus | "pending" | "setAside" | "needsAttention", number>;
	};
	spend: { totalUsd: number; hasEstimate: boolean; budgetUsd: number | null; rows: SpendRow[] };
	/** Whether `learned/` is stamped at the current clearance generation, and if not, why. */
	learned: { current: true } | { current: false; reason: string };
	/** Released flagged chapters. */
	flagged: number[];
	refused: number[];
	blocked: number[];
	lastRun: RunRecord | null;
	engines: EngineReadiness[];
};

/**
 * Raw chapters in the translate range whose translate row has text that is
 * not released: set aside until translate runs again. A stale row before the
 * range (fan text covers that chapter now) is not counted, since no
 * translate run acts on it.
 */
export function setAsideChapters(store: Store): number[] {
	const start = translateStart(store.getAlignment());
	return store
		.listTranslations("translate")
		.filter(
			(t) => t.rawIndex >= start && !t.released && (t.status === "done" || t.status === "flagged"),
		)
		.map((t) => t.rawIndex);
}

/** Builds the status report. Reads only; calls no engine, so it works without any key. */
export function statusReport(workspace: Workspace, engines: EngineProvider): StatusReport {
	const { store, config } = workspace;
	const rawCount = store.chapterCount("raw");
	const alignment = store.getAlignment();
	const start = translateStart(alignment);
	const translations = store.listTranslations("translate");
	const setAside = new Set(setAsideChapters(store));
	// A row with text counts only while released; a stale one is set aside or, before the range, nothing.
	const hasText = (status: TranslationStatus) => status === "done" || status === "flagged";
	const byStatus = (status: TranslationStatus) =>
		translations
			.filter((t) => t.status === status && (t.released || !hasText(status)))
			.map((t) => t.rawIndex);
	const needsAttention = [...byStatus("flagged"), ...byStatus("refused")].filter((i) => i >= start);
	const saved = new Set(translations.map((t) => t.rawIndex));
	let pending = 0;
	for (let i = start; i <= rawCount; i++) if (!saved.has(i) || setAside.has(i)) pending += 1;
	const rows = store.spendByPurpose();
	const bundle = workspace.loadLearned();
	const reason = bundle ? store.clearanceReason() : "nothing was learned yet";
	const learned: StatusReport["learned"] =
		bundle?.generation === store.clearance()
			? { current: true }
			: { current: false, reason: reason ?? "the clearance changed" };

	return {
		book: { title: config.book.title, sourceLang: config.book.sourceLang },
		chapters: {
			raw: rawCount,
			human: store.chapterCount("human"),
			alignedGroups: alignment.length,
			withNotes: store.listNotes().length,
			translateRange: { from: start, to: rawCount },
			translate: {
				done: byStatus("done").length,
				flagged: byStatus("flagged").length,
				refused: byStatus("refused").length,
				blocked: byStatus("blocked").length,
				pending,
				setAside: setAside.size,
				needsAttention: needsAttention.length,
			},
		},
		spend: {
			totalUsd: store.totalSpendUsd(),
			hasEstimate: rows.some((r) => r.hasEstimate),
			budgetUsd: config.budgetUsd,
			rows,
		},
		learned,
		flagged: byStatus("flagged"),
		refused: byStatus("refused"),
		blocked: byStatus("blocked"),
		lastRun: store.listRuns().at(-1) ?? null,
		engines: engineReport(engines),
	};
}
