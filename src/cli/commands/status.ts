// `tsuzuki status`: chapter counts, spend, problem chapters, last run and engines.

import type { RunRecord, SpendRow } from "../../core/store.ts";
import type { EngineId, TranslationStatus } from "../../core/types.ts";
import { translateStart } from "../../translate/index.ts";
import {
	type Command,
	ENGINE_SETUP,
	formatUsd,
	parseFlags,
	print,
	withWorkspace,
} from "../context.ts";

const ENGINE_IDS = [
	"claude-api",
	"openai-api",
	"claude-plan",
] as const satisfies readonly EngineId[];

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
		translate: Record<TranslationStatus | "pending", number>;
	};
	spend: { totalUsd: number; hasEstimate: boolean; budgetUsd: number | null; rows: SpendRow[] };
	/** Whether `learned/` is stamped at the current clearance generation, and if not, why. */
	learned: { current: true } | { current: false; reason: string };
	flagged: number[];
	refused: number[];
	blocked: number[];
	lastRun: RunRecord | null;
	engines: { id: EngineId; available: boolean; reason: string | null }[];
};

const list = (indexes: number[]) => (indexes.length > 0 ? indexes.join(", ") : "none");

/** Shows where the novel stands. Works without any API key. */
export const statusCommand: Command = {
	name: "status",
	summary: "Show chapter counts, spend, flagged chapters and usable engines",
	usage: `Usage: tsuzuki status [-C <dir>] [--json]

  --json              Print the same report as JSON`,
	async run(args, cli) {
		const { values } = parseFlags(args, { json: { type: "boolean" } });
		return withWorkspace(values, null, async (workspace) => {
			const { store, config } = workspace;
			const rawCount = store.chapterCount("raw");
			const alignment = store.getAlignment();
			const start = translateStart(alignment);
			const translations = store.listTranslations("translate");
			const byStatus = (status: TranslationStatus) =>
				translations.filter((t) => t.status === status).map((t) => t.rawIndex);
			const saved = new Set(translations.map((t) => t.rawIndex));
			let pending = 0;
			for (let i = start; i <= rawCount; i++) if (!saved.has(i)) pending += 1;
			const rows = store.spendByPurpose();
			const bundle = workspace.loadLearned();
			const reason = bundle ? store.clearanceReason() : "nothing was learned yet";
			const learned: StatusReport["learned"] =
				bundle?.generation === store.clearance()
					? { current: true }
					: { current: false, reason: reason ?? "the clearance changed" };

			const report: StatusReport = {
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
				engines: ENGINE_IDS.map((id) => {
					const availability = cli.engines(id);
					return availability.kind === "ready"
						? { id, available: true, reason: null }
						: { id, available: false, reason: availability.reason };
				}),
			};

			if (values.json) {
				print(cli, JSON.stringify(report, null, 2));
				return 0;
			}
			const c = report.chapters;
			const t = c.translate;
			const tilde = report.spend.hasEstimate ? "~" : "";
			print(cli, `${report.book.title} (${report.book.sourceLang})`);
			print(
				cli,
				`Chapters: ${c.raw} raw, ${c.human} human, ${c.alignedGroups} aligned groups, ${c.withNotes} with prepass notes.`,
			);
			print(
				cli,
				`Translate (raw ${c.translateRange.from}–${c.translateRange.to}): ${t.done} done, ${t.flagged} flagged, ${t.refused} refused, ${t.blocked} blocked, ${t.pending} pending.`,
			);
			print(
				cli,
				`Flagged: ${list(report.flagged)}. Refused: ${list(report.refused)}. Blocked: ${list(report.blocked)}.`,
			);
			const budget =
				report.spend.budgetUsd === null
					? "no budget"
					: `budget ${formatUsd(report.spend.budgetUsd)}`;
			print(
				cli,
				report.learned.current
					? "Learned data: current"
					: `Learned data: out of date (${report.learned.reason}). Run tsuzuki learn, then tsuzuki prepass.`,
			);
			print(cli, `Spend: ${tilde}${formatUsd(report.spend.totalUsd)} in total (${budget}).`);
			for (const r of rows) {
				print(
					cli,
					`  ${r.purpose.padEnd(10)} ${r.engine.padEnd(11)} ${r.model.padEnd(18)} ${String(r.calls).padStart(6)} calls  ${r.hasEstimate ? "~" : ""}${formatUsd(r.costUsd)}`,
				);
			}
			const run = report.lastRun;
			print(
				cli,
				run
					? `Last run: ${run.command} #${run.id}, ${run.outcome ?? "did not finish"} (${run.startedAt}).`
					: "Last run: none.",
			);
			print(cli, "Engines:");
			for (const e of report.engines) {
				print(
					cli,
					e.available
						? `  ${e.id}: ready`
						: `  ${e.id}: unavailable (${e.reason}). ${ENGINE_SETUP[e.id]}`,
				);
			}
			return 0;
		});
	},
};
