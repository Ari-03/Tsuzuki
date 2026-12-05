// Which engines a command may use on a novel: the one provider every sending
// step gets (clearance gate plus the fake-engine folder guard), the check that
// a configured engine is set up, and the per-engine readiness report.

import type { Workspace } from "../core/store.ts";
import type { EngineId, ModelChoice } from "../core/types.ts";
import type { EngineProvider } from "../engines/engine.ts";
import { type BeforeAttempt, clearanceGate } from "../engines/gate.ts";

/** Meta key set on a novel folder the first time an engine is called with TSUZUKI_ENGINE=fake. */
export const FAKE_ENGINE_META_KEY = "fake_engine_used";

/**
 * The fake engine's content checks always come back clean, so its notes must never
 * clear a chapter for a real model. A mutating command without TSUZUKI_ENGINE=fake
 * refuses to run on a folder `markFakeUse` marked. `prepareRun` checks it
 * before any write (U75), and `workspaceEngines` again when a run takes its provider.
 */
export function guardFakeMarker(workspace: Workspace, env: NodeJS.ProcessEnv = process.env): void {
	if (env.TSUZUKI_ENGINE === "fake") return;
	if (workspace.store.getMeta(FAKE_ENGINE_META_KEY) !== null) {
		throw new Error(
			"This novel folder was used with TSUZUKI_ENGINE=fake, so its content checks are fake. " +
				'Start a new folder with "tsuzuki init" before using a real engine.',
		);
	}
}

/**
 * Under TSUZUKI_ENGINE=fake, wraps `engines` so the folder is marked right before
 * its first engine call; otherwise returns `engines` as is. Every command that
 * calls an engine gets its provider from `workspaceEngines`, which passes it through
 * here while the command holds the novel's lock.
 */
export function markFakeUse(
	workspace: Workspace,
	engines: EngineProvider,
	env: NodeJS.ProcessEnv = process.env,
): EngineProvider {
	if (env.TSUZUKI_ENGINE !== "fake") return engines;
	const { store } = workspace;
	return (id) => {
		const availability = engines(id);
		if (availability.kind === "unavailable") return availability;
		const { engine } = availability;
		return {
			kind: "ready",
			engine: {
				id: engine.id,
				complete(request, signal) {
					if (store.getMeta(FAKE_ENGINE_META_KEY) === null) {
						store.setMeta(FAKE_ENGINE_META_KEY, new Date().toISOString());
					}
					return engine.complete(request, signal);
				},
			},
		};
	};
}

/**
 * The provider every step that sends gets: `engines` behind the clearance
 * gate (ADR 0001), marked under TSUZUKI_ENGINE=fake. Injected fakes pass the
 * same gate. Nothing else may hand a provider to a step that sends. Throws
 * without the fake engine in a folder the fake engine was used in, so commands
 * that send nothing (export, import, align without --verify) still work there.
 * `beforeAttempt` is the run controller's hook (`driveStep`), which the gate
 * awaits before each attempt.
 */
export function workspaceEngines(
	engines: EngineProvider,
	workspace: Workspace,
	beforeAttempt?: BeforeAttempt,
): EngineProvider {
	guardFakeMarker(workspace);
	return markFakeUse(workspace, clearanceGate(engines, workspace.store, undefined, beforeAttempt));
}

/** What to do when an engine is missing, by engine. */
export const ENGINE_SETUP: Record<EngineId, string> = {
	"claude-api": "Set ANTHROPIC_API_KEY or run `ant auth login`.",
	"openai-api": "Set OPENAI_API_KEY.",
	"claude-plan": "The claude-plan engine is not part of v1.",
};

/**
 * Throws a plain sentence when the engine for `choice` is unavailable: what to set up for
 * that engine, and the tsuzuki.json `block` that asked for it, as the other way out.
 */
export function requireEngine(
	engines: EngineProvider,
	choice: ModelChoice,
	block: "translate" | "cheap",
): void {
	const availability = engines(choice.engine);
	if (availability.kind === "unavailable") {
		const [other, name] =
			choice.engine === "claude-api" ? ["openai", "OpenAI"] : ["claude", "Claude"];
		throw new Error(
			`Engine ${choice.engine} is unavailable (${availability.reason}). ${ENGINE_SETUP[choice.engine]} ` +
				`Or point the \`${block}\` block of tsuzuki.json at another engine (\`tsuzuki init --provider ${other}\` sets up a new novel for ${name}).`,
		);
	}
}

/**
 * The plain sentence for a run none of whose configured engines (`choices`:
 * the translate choice, then the fallback) can be used: each engine, why,
 * and what to set up. Plans carry it (`TranslatePlan.noEngine`) and a start
 * refuses with it (U69).
 */
export function noEngineSentence(engines: EngineProvider, choices: ModelChoice[]): string {
	const missing = [...new Set(choices.map((choice) => choice.engine))].flatMap((id) => {
		const availability = engines(id);
		return availability.kind === "unavailable" ? [{ id, reason: availability.reason }] : [];
	});
	const reasons = missing.map(({ id, reason }) => `${id} is unavailable (${reason})`).join(" and ");
	const setup = missing.map(({ id }) => ENGINE_SETUP[id]).join(" ");
	return `No engine can be used: ${reasons}. ${setup}`;
}

const ENGINE_IDS = [
	"claude-api",
	"openai-api",
	"claude-plan",
] as const satisfies readonly EngineId[];

/** One engine's readiness, as `status` and the settings page show it. */
export type EngineReadiness = { id: EngineId; available: boolean; reason: string | null };

/** Whether each engine is ready, and why not when it is not. Calls no engine. */
export function engineReport(engines: EngineProvider): EngineReadiness[] {
	return ENGINE_IDS.map((id) => {
		const availability = engines(id);
		return availability.kind === "ready"
			? { id, available: true, reason: null }
			: { id, available: false, reason: availability.reason };
	});
}
