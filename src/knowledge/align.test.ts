import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Workspace } from "../core/store.ts";
import type { Chapter, Side } from "../core/types.ts";
import { EngineError } from "../engines/engine.ts";
import { align, budgetGuard, SAME_SCHEMA } from "./index.ts";
import { fakeProvider, tempWorkspace } from "./test-books.ts";

// Text of exactly `length` characters, cut from a repeated sentence and split into paragraphs.
function filler(sentence: string, length: number): string {
	const text = sentence.repeat(Math.ceil(length / sentence.length)).slice(0, length);
	return text.replace(/(.{400})/gu, "$1\n\n").trim();
}

const rawLength = (n: number) => 2000 + ((n * 7919) % 2000);
const humanLength = (n: number, share = 1) => Math.round(rawLength(n) * 1.3 * share);

function chapter(side: Side, index: number, title: string, length: number): Chapter {
	const sentence = side === "raw" ? "王明在山上修炼。" : "Wang Ming trained on the mountain. ";
	return { side, index, title, text: filler(sentence, length), sourceRef: "", sha256: "" };
}

// Raw 3 is split into human 3-4, raw 5-6 are merged into human 6; raw 8 is untranslated.
function importBook(workspace: Workspace): void {
	const raw = Array.from({ length: 8 }, (_, i) =>
		chapter("raw", i + 1, `第${i + 1}章`, rawLength(i + 1)),
	);
	const human: [string, number][] = [
		["Chapter 1", humanLength(1)],
		["Chapter 2", humanLength(2)],
		["Chapter 3 (1)", humanLength(3, 0.5)],
		["Chapter 3 (2)", humanLength(3, 0.5)],
		["Chapter 4", humanLength(4)],
		["Chapter 5-6", humanLength(5) + humanLength(6)],
		["Chapter 7", humanLength(7)],
	];
	workspace.store.replaceChapters("raw", raw);
	workspace.store.replaceChapters(
		"human",
		human.map(([title, length], i) => chapter("human", i + 1, title, length)),
	);
}

const pairs = (
	groups: {
		raw: { from: number; to: number } | null;
		human: { from: number; to: number } | null;
	}[],
) =>
	groups.map((g) => [
		g.raw && `${g.raw.from}-${g.raw.to}`,
		g.human && `${g.human.from}-${g.human.to}`,
	]);

let workspace: Workspace;
let cleanup: () => void;
beforeEach(() => {
	({ workspace, cleanup } = tempWorkspace("zh"));
	importBook(workspace);
});
afterEach(() => cleanup());

describe("align", () => {
	test("finds the split and the merge, saves them and reports where translation starts", async () => {
		const result = await align(workspace, { verify: null, overrides: [] });
		const expected = [
			["1-1", "1-1"],
			["2-2", "2-2"],
			["3-3", "3-4"],
			["4-4", "5-5"],
			["5-6", "6-6"],
			["7-7", "7-7"],
		];
		expect(pairs(result.groups)).toEqual(expected);
		expect(pairs(workspace.store.getAlignment())).toEqual(expected);
		expect(result.firstUntranslatedRaw).toBe(8);
		expect(pairs(result.weak)).toEqual([
			["3-3", "3-4"],
			["5-6", "6-6"],
		]);
		expect(workspace.store.totalSpendUsd()).toBe(0);
	});

	test("verify marks weak groups and the last group verified and books align spend", async () => {
		const runId = workspace.store.startRun("align");
		const { fake, engines } = fakeProvider({
			respond: () => ({ kind: "ok", text: JSON.stringify({ same: true }) }),
		});
		const signal = new AbortController().signal;
		const result = await align(workspace, { verify: { engines, runId, signal }, overrides: [] });

		expect(fake.calls).toHaveLength(3);
		for (const call of fake.calls) {
			expect(call.purpose).toBe("align");
			expect(call.json).toBe(SAME_SCHEMA);
			expect(call.model).toBe(workspace.config.cheap.model);
			// Each side sends at most its first and last 600 characters.
			expect([...call.body.replace(/[^\p{Script=Han}]/gu, "")].length).toBeLessThanOrEqual(1200);
		}
		expect(result.weak).toEqual([]);
		const verified = result.groups.filter((g) => g.method === "verified");
		expect(pairs(verified)).toEqual([
			["3-3", "3-4"],
			["5-6", "6-6"],
			["7-7", "7-7"],
		]);
		for (const g of verified) expect(g.confidence).toBeGreaterThanOrEqual(0.9);
		expect(workspace.store.getAlignment().filter((g) => g.method === "verified")).toHaveLength(3);
		const [spend] = workspace.store.spendByPurpose();
		expect(spend).toMatchObject({ purpose: "align", calls: 3 });
	});

	test("verify through a budget guard stops before a call the budget cannot cover", async () => {
		const runId = workspace.store.startRun("align");
		const { fake, engines } = fakeProvider({
			respond: () => ({ kind: "ok", text: JSON.stringify({ same: true }) }),
		});
		const guarded = budgetGuard(engines, workspace.store, () => 0);
		const signal = new AbortController().signal;
		const result = await align(workspace, {
			verify: { engines: guarded, runId, signal },
			overrides: [],
		});
		expect(fake.calls).toHaveLength(0);
		expect(result.unverified).toBe(3);
		expect(workspace.store.getAlignment()).toEqual(result.groups);
	});

	test("verify never sends a group whose raw chapter is flagged for minors", async () => {
		workspace.store.saveNotes({
			rawIndex: 5,
			summary: "",
			terms: [],
			contentFlags: { sexualContent: "explicit", minorsInSexualContent: true },
			model: "claude-haiku-5-5",
		});
		const runId = workspace.store.startRun("align");
		const { fake, engines } = fakeProvider({
			respond: () => ({ kind: "ok", text: JSON.stringify({ same: true }) }),
		});
		const signal = new AbortController().signal;
		const result = await align(workspace, { verify: { engines, runId, signal }, overrides: [] });
		expect(result.skipped).toBe(1);
		expect(fake.calls).toHaveLength(2);
		for (const call of fake.calls) expect(call.body).not.toContain("chapters 5–6");
		expect(result.groups.find((g) => g.raw?.from === 5)?.method).toBe("auto");
	});

	test("verify skips a group flagged for minors during an earlier call", async () => {
		const runId = workspace.store.startRun("align");
		const { fake, engines } = fakeProvider({
			respond: (request) => {
				// The last group (raw 7) is checked last; a concurrent job flags it during the first call.
				if (fake.calls.length === 1) {
					expect(request.body).not.toMatch(/Source chapters 7\b/);
					workspace.store.saveNotes({
						rawIndex: 7,
						summary: "",
						terms: [],
						contentFlags: { sexualContent: "explicit", minorsInSexualContent: true },
						model: "claude-haiku-5-5",
					});
				}
				return { kind: "ok", text: JSON.stringify({ same: true }) };
			},
		});
		const signal = new AbortController().signal;
		const result = await align(workspace, { verify: { engines, runId, signal }, overrides: [] });
		expect(result.skipped).toBe(1);
		expect(fake.calls).toHaveLength(2);
		for (const call of fake.calls) expect(call.body).not.toMatch(/Source chapters 7\b/);
		expect(result.groups.find((g) => g.raw?.from === 7)?.method).toBe("auto");
	});

	test("a no keeps the group weak and unverified", async () => {
		const runId = workspace.store.startRun("align");
		const { engines } = fakeProvider({
			respond: (request) => ({
				kind: "ok",
				text: JSON.stringify({ same: !request.body.includes("chapters 5–6") }),
			}),
		});
		const signal = new AbortController().signal;
		const result = await align(workspace, { verify: { engines, runId, signal }, overrides: [] });
		expect(pairs(result.weak)).toEqual([["5-6", "6-6"]]);
		expect(result.groups.find((g) => g.raw?.from === 5)?.method).toBe("auto");
	});

	test("an override replaces every auto group it overlaps", async () => {
		const result = await align(workspace, {
			verify: null,
			overrides: [{ raw: { from: 3, to: 4 }, human: { from: 3, to: 5 } }],
		});
		expect(pairs(result.groups)).toEqual([
			["1-1", "1-1"],
			["2-2", "2-2"],
			["3-4", "3-5"],
			["5-6", "6-6"],
			["7-7", "7-7"],
		]);
		expect(result.groups[2]).toMatchObject({ method: "manual", confidence: 1 });
		await expect(
			align(workspace, {
				verify: null,
				overrides: [{ raw: { from: 7, to: 9 }, human: { from: 7, to: 7 } }],
			}),
		).rejects.toThrow(/outside/);
	});

	test("verify with an unavailable engine throws with the reason; engine errors propagate", async () => {
		const signal = new AbortController().signal;
		const runId = workspace.store.startRun("align");
		const unavailable = () =>
			({ kind: "unavailable", id: "claude-api", reason: "no credentials" }) as const;
		await expect(
			align(workspace, { verify: { engines: unavailable, runId, signal }, overrides: [] }),
		).rejects.toThrow(/no credentials/);
		const { engines } = fakeProvider({
			respond: () => ({
				kind: "error",
				error: new EngineError("credit-exhausted", "Your credit balance is too low", {
					engine: "claude-api",
				}),
			}),
		});
		await expect(
			align(workspace, { verify: { engines, runId, signal }, overrides: [] }),
		).rejects.toMatchObject({
			kind: "credit-exhausted",
		});
	});
});
