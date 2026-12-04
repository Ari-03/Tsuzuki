// Key controls for a running step (ARCHITECTURE section 9). They only call
// the controller; drawing is the status line's job.

import type { RunController } from "../core/run.ts";

/** The part of a readable stream the controls use. `process.stdin` fits. */
export type KeyInput = {
	on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
	off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
	resume(): unknown;
	pause(): unknown;
	setRawMode?: (mode: boolean) => unknown;
	isRaw?: boolean;
};

/** Where SIGINT comes from. `process` fits; tests pass an emitter. */
export type SignalSource = {
	on(event: "SIGINT", listener: () => void): unknown;
	off(event: "SIGINT", listener: () => void): unknown;
};

/** Options of `attachControls`. */
export type ControlsOptions = {
	/** With a TTY, keys are read in raw mode; without one only SIGINT is handled. */
	isTty: boolean;
	/** A prompt to show in place of the key hints, or null to clear it. */
	onMessage?: (message: string | null) => void;
	signals?: SignalSource;
};

const CTRL_C = "\x03";
const ESC = "\x1b";
const BACKSPACE = new Set(["\x7f", "\b"]);
const ENTER = new Set(["\r", "\n"]);

/**
 * Maps keys to controller calls: p pause, r resume, s stop (a second s
 * confirms while jobs are in flight or the step's paid `finish` runs, unless
 * the run is paused, when nothing is sent), b then a dollar amount and Enter sets
 * the budget (Esc cancels), + and - change concurrency, Ctrl-C once pauses
 * and twice stops. Without a TTY, SIGINT once pauses and twice stops.
 * A budget the controller refuses (an amount below zero, or tsuzuki.json
 * could not be written) is shown as a message until the next key, and the
 * budget stays as it was. Returns the detach function, which always restores
 * the terminal mode.
 */
export function attachControls(
	controller: RunController,
	input: KeyInput,
	options: ControlsOptions,
): () => void {
	const message = options.onMessage ?? (() => {});
	const signals = options.signals ?? process;
	let interrupts = 0;

	const interrupt = () => {
		interrupts += 1;
		if (interrupts === 1) controller.pause();
		else controller.stop();
	};

	if (!options.isTty) {
		signals.on("SIGINT", interrupt);
		return () => {
			signals.off("SIGINT", interrupt);
		};
	}

	let mode: { kind: "keys" } | { kind: "confirm-stop" } | { kind: "budget"; typed: string } = {
		kind: "keys",
	};
	// True while a refused budget's sentence is shown; the next key clears it.
	let notice = false;

	// Sets the budget, or shows why it could not be set. Thrown inside a key handler, the
	// error would be uncaught and could end the command.
	const setBudget = (amount: number) => {
		try {
			controller.setBudget(amount);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			notice = true;
			message(`The budget was not changed: ${reason}`);
		}
	};

	const key = (ch: string) => {
		if (notice) {
			notice = false;
			message(null);
		}
		if (ch === CTRL_C) {
			mode = { kind: "keys" };
			message(null);
			return interrupt();
		}
		if (mode.kind === "budget") {
			if (ENTER.has(ch)) {
				const { typed } = mode;
				mode = { kind: "keys" };
				message(null);
				const amount = Number(typed);
				if (typed !== "" && Number.isFinite(amount)) setBudget(amount);
			} else if (ch === ESC) {
				mode = { kind: "keys" };
				message(null);
			} else if (BACKSPACE.has(ch)) {
				mode = { kind: "budget", typed: mode.typed.slice(0, -1) };
				message(`new budget: $${mode.typed}  (Enter to apply, Esc to cancel)`);
			} else if (/[0-9.]/.test(ch)) {
				mode = { kind: "budget", typed: mode.typed + ch };
				message(`new budget: $${mode.typed}  (Enter to apply, Esc to cancel)`);
			}
			return;
		}
		if (mode.kind === "confirm-stop") {
			mode = { kind: "keys" };
			message(null);
			if (ch === "s") controller.stop();
			return;
		}
		switch (ch) {
			case "p":
				return controller.pause();
			case "r":
				return controller.resume();
			case "s": {
				const { inFlight, finishing, state } = controller.snapshot();
				// A paused run's jobs and finishing calls are held before their next attempt: nothing to cut off.
				if ((inFlight === 0 && !finishing) || state.kind === "paused") return controller.stop();
				mode = { kind: "confirm-stop" };
				return message(
					finishing
						? "press s again to stop and cut off the calls that finish the run (they may still be billed); any other key cancels"
						: `press s again to stop and abort ${inFlight} in-flight calls (they may still be billed); any other key cancels`,
				);
			}
			case "b":
				mode = { kind: "budget", typed: "" };
				return message("new budget: $  (Enter to apply, Esc to cancel)");
			case "+":
			case "=":
				return controller.setConcurrency(controller.snapshot().concurrency + 1);
			case "-":
				return controller.setConcurrency(Math.max(1, controller.snapshot().concurrency - 1));
		}
	};

	const onData = (chunk: Buffer | string) => {
		const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
		// An escape sequence (arrow keys) arrives as one chunk; only a lone Esc cancels.
		if (text.startsWith(ESC) && text.length > 1) return;
		for (const ch of text) key(ch);
	};

	const wasRaw = input.isRaw ?? false;
	input.setRawMode?.(true);
	input.on("data", onData);
	input.resume();
	const restore = () => {
		input.setRawMode?.(wasRaw);
	};
	process.once("exit", restore);

	return () => {
		input.off("data", onData);
		input.pause();
		restore();
		process.off("exit", restore);
	};
}
