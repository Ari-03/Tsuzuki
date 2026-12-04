import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Workspace } from "../core/store.ts";
import type { Chapter, GlossaryEntry, Side } from "../core/types.ts";
import { EngineError, type EngineRequest } from "../engines/engine.ts";
import type { FakeReply } from "../engines/fake.ts";
import { align, BudgetReached, budgetGuard, NOTES_SCHEMA, SAME_SCHEMA } from "./index.ts";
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
	return {
		side,
		index,
		title,
		text: filler(sentence, length),
		sourceRef: "",
		sha256: `${side}-${index}`,
	};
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

// The raw chapter a content-check request is for, read from its body ("Chapter 3: …").
const notesChapter = (request: EngineRequest) => Number(/^Chapter (\d+):/.exec(request.body)?.[1]);

// Content checks get clean notes (minors flagged for `flagged`); verify requests get `same`.
const answering =
	(same: (request: EngineRequest) => boolean = () => true, flagged: number[] = []) =>
	(request: EngineRequest): FakeReply => {
		if (request.json !== NOTES_SCHEMA) {
			return { kind: "ok", text: JSON.stringify({ same: same(request) }) };
		}
		const minors = flagged.includes(notesChapter(request));
		const contentFlags = {
			sexualContent: minors ? "explicit" : "none",
			minorsInSexualContent: minors,
		};
		return { kind: "ok", text: JSON.stringify({ summary: "", terms: [], contentFlags }) };
	};

const verifyCalls = (calls: EngineRequest[]) => calls.filter((c) => c.json === SAME_SCHEMA);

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
			respond: answering(),
		});
		const signal = new AbortController().signal;
		const result = await align(workspace, { verify: { engines, runId, signal }, overrides: [] });

		expect(verifyCalls(fake.calls)).toHaveLength(3);
		for (const call of verifyCalls(fake.calls)) {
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
		// Raw 3, 5, 6 and 7 were checked first, booked as prepass.
		expect(workspace.store.spendByPurpose()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ purpose: "align", calls: 3 }),
				expect.objectContaining({ purpose: "prepass", calls: 4 }),
			]),
		);
	});

	test("verify through a budget guard stops before a call the budget cannot cover", async () => {
		const runId = workspace.store.startRun("align");
		const { fake, engines } = fakeProvider({
			respond: answering(),
		});
		const guarded = budgetGuard(engines, workspace.store, () => 0);
		const signal = new AbortController().signal;
		const result = await align(workspace, {
			verify: { engines: guarded, runId, signal },
			overrides: [],
		});
		expect(fake.calls).toHaveLength(0);
		expect(result.unverified).toBe(3);
		expect(result.stoppedBy).toBeInstanceOf(BudgetReached);
		expect(workspace.store.getAlignment()).toEqual(result.groups);
	});

	test("verify stopped by a clearance change says so, not that the budget ran out", async () => {
		const runId = workspace.store.startRun("align");
		const changed = new EngineError("clearance-changed", "raw chapter 3 was flagged", {
			engine: "claude-api",
		});
		const engines = () =>
			({
				kind: "ready",
				engine: { id: "claude-api", complete: () => Promise.reject(changed) },
			}) as const;
		const result = await align(workspace, {
			verify: { engines, runId, signal: new AbortController().signal },
			overrides: [],
		});
		expect(result.unverified).toBe(3);
		expect(result.stoppedBy).toBe(changed);
	});

	test("verify never sends a group whose raw chapter is flagged for minors", async () => {
		workspace.store.saveNotes({
			rawIndex: 5,
			summary: "",
			terms: [],
			contentFlags: { sexualContent: "explicit", minorsInSexualContent: true, checkRefused: false },
			model: "claude-haiku-5-5",
			generation: workspace.store.clearance(),
			promptHash: null,
		});
		const runId = workspace.store.startRun("align");
		const { fake, engines } = fakeProvider({
			respond: answering(),
		});
		const signal = new AbortController().signal;
		const result = await align(workspace, { verify: { engines, runId, signal }, overrides: [] });
		expect(result.skipped).toBe(1);
		expect(verifyCalls(fake.calls)).toHaveLength(2);
		for (const call of fake.calls) expect(call.body).not.toContain("chapters 5–6");
		expect(fake.calls.filter((c) => c.json === NOTES_SCHEMA).map(notesChapter)).toEqual([3, 7]);
		expect(result.groups.find((g) => g.raw?.from === 5)?.method).toBe("auto");
	});

	test("verify skips a group flagged for minors during an earlier call", async () => {
		const runId = workspace.store.startRun("align");
		const base = answering();
		const { fake, engines } = fakeProvider({
			respond: (request) => {
				// The last group (raw 7) is checked last; a concurrent job flags it during the first call.
				if (fake.calls.length === 1) {
					expect(request.body).not.toMatch(/Source chapters 7\b/);
					workspace.store.saveNotes({
						rawIndex: 7,
						summary: "",
						terms: [],
						contentFlags: {
							sexualContent: "explicit",
							minorsInSexualContent: true,
							checkRefused: false,
						},
						model: "claude-haiku-5-5",
						generation: workspace.store.clearance(),
						promptHash: null,
					});
				}
				return base(request);
			},
		});
		const signal = new AbortController().signal;
		const result = await align(workspace, { verify: { engines, runId, signal }, overrides: [] });
		expect(result.skipped).toBe(1);
		expect(verifyCalls(fake.calls)).toHaveLength(2);
		for (const call of fake.calls) expect(call.body).not.toMatch(/Source chapters 7\b/);
		expect(result.groups.find((g) => g.raw?.from === 7)?.method).toBe("auto");
	});

	test("verify sends a group only after a content check of each of its raw chapters", async () => {
		const runId = workspace.store.startRun("align");
		const { fake, engines } = fakeProvider({ respond: answering() });
		const signal = new AbortController().signal;
		await align(workspace, { verify: { engines, runId, signal }, overrides: [] });
		const sent = verifyCalls(fake.calls);
		expect(sent).toHaveLength(3);
		for (const request of sent) {
			const [, from = "0", to = from] = /Source chapters (\d+)(?:–(\d+))?/.exec(request.body) ?? [];
			const checked = fake.calls
				.slice(0, fake.calls.indexOf(request))
				.filter((c) => c.json === NOTES_SCHEMA)
				.map(notesChapter);
			for (let n = Number(from); n <= Number(to); n++) expect(checked).toContain(n);
		}
	});

	test("verify sends a raw chapter the check flags nowhere but its own check", async () => {
		const marker = "【第五章标记】";
		const raw = workspace.store.listChapters("raw").map((info) => {
			const c = workspace.store.getChapter("raw", info.index);
			if (!c) throw new Error("missing chapter");
			return c.index === 5 ? { ...c, text: `${marker}${c.text}` } : c;
		});
		workspace.store.replaceChapters("raw", raw);
		const runId = workspace.store.startRun("align");
		const { fake, engines } = fakeProvider({ respond: answering(() => true, [5]) });
		const signal = new AbortController().signal;
		const result = await align(workspace, { verify: { engines, runId, signal }, overrides: [] });
		const carrying = fake.calls.filter((c) => c.body.includes(marker));
		expect(carrying).toHaveLength(1);
		expect(carrying[0]?.json).toBe(NOTES_SCHEMA);
		expect(result.skipped).toBe(1);
		expect(result.groups.find((g) => g.raw?.from === 5)?.method).toBe("auto");
	});

	test("a no keeps the group weak and unverified", async () => {
		const runId = workspace.store.startRun("align");
		const { engines } = fakeProvider({
			respond: answering((request) => !request.body.includes("chapters 5–6")),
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

	test("A29: --set with --verify commits the new ranges before it sends anything", async () => {
		await align(workspace, { verify: null, overrides: [] });
		const entry: GlossaryEntry = {
			source: "王明",
			rendering: "Wang Ming",
			type: "character",
			gender: "male",
			aliases: [],
			status: "locked",
			origin: "human",
			acceptedRenderings: [],
			reading: null,
			allowShort: false,
			chapterCount: 3,
			firstSeen: 3,
			note: null,
		};
		const before = workspace.store.clearance();
		workspace.saveLearned({ glossary: { version: 1, sourceLang: "zh", entries: [entry] } }, before);
		const runId = workspace.store.startRun("align");
		const { fake, engines } = fakeProvider({ respond: answering() }, workspace.store);
		const signal = new AbortController().signal;
		const result = await align(workspace, {
			verify: { engines, runId, signal },
			overrides: [{ raw: { from: 3, to: 4 }, human: { from: 3, to: 5 } }],
		});
		const after = workspace.store.clearance();
		expect(after).toBe(before + 1);
		expect(fake.calls.length).toBeGreaterThan(0);
		for (const call of fake.calls) {
			expect(call.generation).toBe(after);
			// The glossary was learned through the old pairing, so the content check goes without it.
			expect(call.prefix).not.toContain("Wang Ming");
		}
		expect(result.groups.at(-1)?.method).toBe("verified");
		expect(workspace.store.getAlignment()).toEqual(result.groups);
		expect(workspace.store.clearance()).toBe(after);
	});

	test("a manual group survives a later plain align, and two --set runs keep both", async () => {
		const first = { raw: { from: 3, to: 4 }, human: { from: 3, to: 5 } };
		const second = { raw: { from: 7, to: 7 }, human: { from: 7, to: 7 } };
		await align(workspace, { verify: null, overrides: [first] });
		await align(workspace, { verify: null, overrides: [second] });
		const { groups } = await align(workspace, { verify: null, overrides: [] });
		const manual = groups.filter((g) => g.method === "manual");
		expect(pairs(manual)).toEqual([
			["3-4", "3-5"],
			["7-7", "7-7"],
		]);
		expect(pairs(workspace.store.getAlignment().filter((g) => g.method === "manual"))).toEqual(
			pairs(manual),
		);
	});

	test("a new --set wins over a saved manual group it overlaps", async () => {
		await align(workspace, {
			verify: null,
			overrides: [{ raw: { from: 3, to: 4 }, human: { from: 3, to: 5 } }],
		});
		const { groups } = await align(workspace, {
			verify: null,
			overrides: [{ raw: { from: 3, to: 3 }, human: { from: 3, to: 4 } }],
		});
		expect(pairs(groups.filter((g) => g.method === "manual"))).toEqual([["3-3", "3-4"]]);
	});

	test("narrowing a saved manual group gives its other chapters back to the automatic alignment", async () => {
		await align(workspace, {
			verify: null,
			overrides: [{ raw: { from: 1, to: 2 }, human: { from: 1, to: 2 } }],
		});
		const { groups } = await align(workspace, {
			verify: null,
			overrides: [{ raw: { from: 1, to: 1 }, human: { from: 1, to: 1 } }],
		});
		expect(pairs(groups.slice(0, 2))).toEqual([
			["1-1", "1-1"],
			["2-2", "2-2"],
		]);
		expect(groups.map((g) => g.method).slice(0, 2)).toEqual(["manual", "auto"]);
	});

	test("verify after a budget stop calls only for the groups not yet verified", async () => {
		const runId = workspace.store.startRun("align");
		const signal = new AbortController().signal;
		const first = fakeProvider({ respond: answering() });
		// The budget runs out once one group is verified.
		const limited = () =>
			({
				kind: "ready",
				engine: {
					id: "claude-api",
					complete: (request: EngineRequest, s: AbortSignal) =>
						verifyCalls(first.fake.calls).length > 0
							? Promise.reject(new BudgetReached(1, 1))
							: first.fake.complete(request, s),
				},
			}) as const;
		const stopped = await align(workspace, {
			verify: { engines: limited, runId, signal },
			overrides: [],
		});
		expect(stopped.unverified).toBe(2);
		const verifiedFirst = stopped.groups.filter((g) => g.method === "verified");
		expect(verifiedFirst).toHaveLength(1);
		const checkedFirst = workspace.store.listNotes().map((n) => n.rawIndex);

		const second = fakeProvider({ respond: answering() });
		const resumed = await align(workspace, {
			verify: { engines: second.engines, runId, signal },
			overrides: [],
		});
		const sent = verifyCalls(second.fake.calls);
		expect(sent).toHaveLength(2);
		const label = `Source chapters ${verifiedFirst[0]?.raw?.from}`;
		for (const call of sent) expect(call.body).not.toMatch(new RegExp(`${label}\\b`));
		for (const n of second.fake.calls.filter((c) => c.json === NOTES_SCHEMA).map(notesChapter)) {
			expect(checkedFirst).not.toContain(n);
		}
		expect(pairs(resumed.groups.filter((g) => g.method === "verified"))).toEqual([
			["3-3", "3-4"],
			["5-6", "6-6"],
			["7-7", "7-7"],
		]);
	});

	test("reset drops saved manual and verified groups and restores the automatic alignment", async () => {
		const automatic = pairs((await align(workspace, { verify: null, overrides: [] })).groups);
		const runId = workspace.store.startRun("align");
		const { engines } = fakeProvider({ respond: answering() });
		const signal = new AbortController().signal;
		await align(workspace, {
			verify: { engines, runId, signal },
			overrides: [{ raw: { from: 1, to: 2 }, human: { from: 1, to: 2 } }],
		});
		const { groups } = await align(workspace, { verify: null, overrides: [], reset: true });
		expect(pairs(groups)).toEqual(automatic);
		expect(groups.every((g) => g.method === "auto")).toBe(true);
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
