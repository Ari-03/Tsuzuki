// `tsuzuki status`: chapter counts, spend, problem chapters, last run and engines.

import { ENGINE_SETUP, statusReport } from "../../app/index.ts";
import { type Command, formatUsd, parseFlags, print, withWorkspace } from "../context.ts";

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
			const report = statusReport(workspace, cli.engines);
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
			if (t.setAside > 0) {
				print(
					cli,
					`${t.setAside} translated ${t.setAside === 1 ? "chapter is" : "chapters are"} set aside until translate runs again.`,
				);
			}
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
			for (const r of report.spend.rows) {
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
