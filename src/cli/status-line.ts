// The live status line (ARCHITECTURE section 9): a pure renderer of a
// RunSnapshot, and a writer that redraws it in place on a TTY or prints
// plain progress lines without one.

import type { PauseReason, RunSnapshot, RunState } from "../core/run.ts";
import type { EngineErrorKind } from "../engines/engine.ts";
import { formatUsd } from "./context.ts";

/** What the status line shows besides the snapshot itself. */
export type StatusView = {
	command: string;
	snapshot: RunSnapshot;
	engine: string;
	model: string;
	effort: string;
	/** cacheRead ÷ prompt tokens for this run, or null before the first answer. */
	cacheShare: number | null;
	/** True when any spend is an estimate; dollar amounts then get a `~`. */
	hasEstimate: boolean;
};

const BAR_MAX = 20;
const KEY_HINTS = "[p] pause  [r] resume  [s] stop  [b] budget  [+/-] concurrency";

const ENGINE_TROUBLE: Partial<Record<EngineErrorKind, string>> = {
	"credit-exhausted": "the provider says the API credit is used up; add credit",
	"spend-limit": "the provider's spend limit was reached; raise it in the provider console",
	auth: "the provider did not accept the credentials; check the API key or login",
};

const count = (n: number) => n.toLocaleString("en-US");
const width = (text: string) => [...text].length;

/** Cuts a line to `columns` characters, ending in `…` when cut. */
function fit(line: string, columns: number): string {
	const chars = [...line];
	if (chars.length <= columns) return line;
	return columns <= 1
		? chars.slice(0, columns).join("")
		: `${chars.slice(0, columns - 1).join("")}…`;
}

/** Jobs whose result is saved. Failed and aborted jobs stay pending, so they do not count. */
export function savedOf(snapshot: RunSnapshot): number {
	return snapshot.done + snapshot.flagged + snapshot.refused + snapshot.blocked;
}

const unitOf = (command: string) =>
	command === "learn" ? { short: "group", long: "group" } : { short: "ch", long: "chapter" };

function stateText(snapshot: RunSnapshot): string {
	const state: RunState = snapshot.state;
	switch (state.kind) {
		case "idle":
			return "starting";
		case "running":
			return snapshot.finishing ? "finishing" : `running · ${snapshot.inFlight} in flight`;
		case "draining":
			return snapshot.finishing
				? "pausing · finishing"
				: `pausing · ${snapshot.inFlight} in flight`;
		case "stopping":
			return `stopping · ${snapshot.inFlight} in flight`;
		default:
			return state.kind;
	}
}

/**
 * Why the run paused, in plain words, starting with "paused". `interactive`
 * adds the keys to press; otherwise it says how to continue from the shell.
 * A `clearance-changed` pause reads the same either way: no key can fix it.
 */
export function describePause(reason: PauseReason, interactive: boolean): string {
	const again = "run the command again";
	switch (reason.kind) {
		case "user":
			return interactive
				? "paused. Press r to resume, s to quit."
				: `paused. To continue, ${again}.`;
		case "budget":
			return interactive
				? `paused: budget reached (${formatUsd(reason.budgetUsd)}). Press b to raise it, r to resume, s to quit.`
				: `paused: budget reached (${formatUsd(reason.spentUsd)} spent of ${formatUsd(reason.budgetUsd)}). Raise it with --budget and ${again}.`;
		case "engine": {
			if (reason.error === "clearance-changed") {
				return `paused: ${reason.message}. What was learned and noted before that is out of date and is not sent. Run \`tsuzuki learn\`, then \`tsuzuki prepass\`, then run this command again.`;
			}
			const trouble = ENGINE_TROUBLE[reason.error] ?? `the engine failed (${reason.error})`;
			const then = interactive ? "Then press r to resume, or s to quit." : `Then ${again}.`;
			return `paused: ${trouble} (${reason.message}). ${then}`;
		}
		case "failures": {
			const then = interactive ? "Press r to retry, s to quit." : `Fix the cause and ${again}.`;
			return `paused: ${reason.consecutive} jobs failed in a row (last error: ${reason.lastMessage}). ${then}`;
		}
	}
}

/** Saved, refused and failed counts as one line, e.g. `flagged 3 · refused 0 · blocked 0 · failed 1`. */
export function countsText(snapshot: RunSnapshot): string {
	const parts = [
		`flagged ${snapshot.flagged}`,
		`refused ${snapshot.refused}`,
		`blocked ${snapshot.blocked}`,
		`failed ${snapshot.failed}`,
	];
	if (snapshot.aborted > 0) parts.push(`aborted ${snapshot.aborted} (may still be billed)`);
	return parts.join(" · ");
}

/**
 * The five status lines of section 9, each at most `columns` wide: progress
 * and state, engine and cache share, spend, counts, and key hints (or the
 * pause reason when paused).
 */
export function renderStatus(view: StatusView, columns: number): string[] {
	const s = view.snapshot;
	const money = (usd: number) => `${view.hasEstimate ? "~" : ""}${formatUsd(usd)}`;
	const unit = unitOf(view.command);
	const saved = savedOf(s);
	const share = s.total > 0 ? saved / s.total : 1;

	const head = `${view.command}  ${unit.short} ${count(saved)} / ${count(s.total)}`;
	const tail = `${Math.floor(share * 100)}%   ${stateText(s)}`;
	const barWidth = Math.max(0, Math.min(BAR_MAX, columns - width(head) - width(tail) - 4));
	const filled = Math.round(share * barWidth);
	const bar = barWidth > 0 ? `${"█".repeat(filled)}${"░".repeat(barWidth - filled)} ` : "";

	const cache = view.cacheShare === null ? "–" : `${Math.round(view.cacheShare * 100)}%`;
	const budget = s.budgetUsd === null ? "" : ` of ${formatUsd(s.budgetUsd)}`;
	const avg = s.avgCostUsd === null ? "–" : money(s.avgCostUsd);

	const last = ((): string => {
		switch (s.state.kind) {
			case "paused":
				return describePause(s.state.reason, true);
			case "finished":
				return "finished.";
			case "stopped":
				return "stopped. Saved work is kept; run the command again to resume.";
			default:
				return KEY_HINTS;
		}
	})();

	return [
		`${head}  ${bar}${tail}`,
		`${view.engine} · ${view.model} · ${view.effort}      cache ${cache}`,
		`spent ${money(s.spentUsd)}${budget} · ${avg}/${unit.long} · est. total ${money(s.projectedUsd)}`,
		countsText(s),
		last,
	].map((line) => fit(line, columns));
}

/** One plain progress line for logs, used when there is no TTY. */
export function plainStatus(view: StatusView): string {
	const s = view.snapshot;
	const money = (usd: number) => `${view.hasEstimate ? "~" : ""}${formatUsd(usd)}`;
	const state = s.state.kind === "paused" ? describePause(s.state.reason, false) : stateText(s);
	return `${view.command}: ${savedOf(s)}/${s.total} · ${state} · spent ${money(s.spentUsd)} · ${countsText(s)}`;
}

/** Draws snapshots. `update` on every snapshot; `close` draws the last one and stops timers. */
export type StatusWriter = {
	update: (snapshot: RunSnapshot) => void;
	/** Replaces the last line on a TTY (a key prompt), or clears it with null. */
	setMessage: (message: string | null) => void;
	close: () => void;
};

const REDRAW_MS = 250;
const PLAIN_EVERY = 10;

/**
 * On a TTY, redraws the block in place by moving the cursor up over the
 * previous one, at most every 250 ms (state changes draw at once). Without
 * a TTY, prints one plain line per 10 saved jobs and per state change.
 */
export function createStatusWriter(options: {
	write: (text: string) => void;
	isTty: boolean;
	columns: () => number;
	view: (snapshot: RunSnapshot) => StatusView;
	now?: () => number;
}): StatusWriter {
	const now = options.now ?? Date.now;
	let latest: RunSnapshot | null = null;
	let message: string | null = null;
	let drawnLines = 0;
	let lastDraw = Number.NEGATIVE_INFINITY;
	let lastState: string | null = null;
	let lastBucket = 0;
	let timer: ReturnType<typeof setTimeout> | null = null;

	const draw = () => {
		if (timer) clearTimeout(timer);
		timer = null;
		if (!latest) return;
		const lines = renderStatus(options.view(latest), options.columns());
		if (message !== null) lines[lines.length - 1] = message;
		const up = drawnLines > 0 ? `\x1b[${drawnLines}A\r\x1b[J` : "";
		options.write(`${up}${lines.join("\n")}\n`);
		drawnLines = lines.length;
		lastDraw = now();
	};

	const update = (snapshot: RunSnapshot) => {
		latest = snapshot;
		const changed = snapshot.state.kind !== lastState;
		lastState = snapshot.state.kind;
		if (!options.isTty) {
			const bucket = Math.floor(savedOf(snapshot) / PLAIN_EVERY);
			if (changed || bucket > lastBucket) options.write(`${plainStatus(options.view(snapshot))}\n`);
			lastBucket = bucket;
			return;
		}
		const wait = lastDraw + REDRAW_MS - now();
		if (changed || wait <= 0) draw();
		else timer ??= setTimeout(draw, wait);
	};

	return {
		update,
		setMessage(next) {
			message = next;
			if (options.isTty) draw();
		},
		close() {
			if (timer) clearTimeout(timer);
			timer = null;
			if (options.isTty) draw();
		},
	};
}
