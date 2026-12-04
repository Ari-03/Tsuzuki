// Glossary edits (P16): a saved entry is `manual` and keeps learn's counts,
// the bundle's stamp never moves, learn keeps the edit when it rebuilds a
// stale bundle, only manual entries can be deleted, and an edit during a run
// is refused.

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Workspace } from "../../../src/core/store.ts";
import type { GlossaryEntry } from "../../../src/core/types.ts";
import { createFakeEngine } from "../../../src/engines/fake.ts";
import { openWorkspace } from "../../../src/store/index.ts";
import { fakeEngines, prepareNovel, reply, tsuzuki } from "../../../tests/e2e/helpers.ts";
import {
	aliasOfText,
	alreadyThereText,
	GLOSSARY_REFUSALS,
	ownEntryText,
} from "../shared/words-glossary-edit.ts";
import {
	checkGlossaryChange,
	deleteGlossaryEntry,
	entryVersion,
	type GlossaryEdit,
	saveGlossaryEntry,
} from "./glossary.ts";
import { novelDir } from "./library.ts";
import { createRunManager, type RunManager } from "./runs.ts";
import { learnedView } from "./views.ts";

const { engines } = fakeEngines("zh");

let cleanups: (() => void)[] = [];
let managers: RunManager[] = [];
afterEach(async () => {
	await Promise.all(managers.map((runs) => runs.shutdown("abort")));
	for (const cleanup of cleanups.reverse()) cleanup();
	cleanups = [];
	managers = [];
});

/** A zh novel through prepass: its glossary holds 王明 and 青云宗, both locked from the fan translation. */
async function learnedNovel() {
	const fixtures = await prepareNovel("zh", engines);
	cleanups.push(fixtures.cleanup);
	return fixtures;
}

/** Opens the novel with its lock, as a glossary task does, runs `fn`, and closes it. */
async function locked<T>(dir: string, fn: (workspace: Workspace) => Promise<T>): Promise<T> {
	const workspace = openWorkspace(dir, { exclusive: "glossary test" });
	try {
		return await fn(workspace);
	} finally {
		workspace.close();
	}
}

/** The bundle's stamp, the clearance generation and the glossary on disk. */
function bundle(dir: string) {
	const workspace = openWorkspace(dir);
	try {
		const learned = workspace.loadLearned();
		const file: { entries: GlossaryEntry[] } = JSON.parse(
			readFileSync(workspace.paths.glossary, "utf8"),
		);
		return {
			stamp: learned?.generation ?? null,
			clearance: workspace.store.clearance(),
			entries: file.entries,
			entry: (source: string) => file.entries.find((entry) => entry.source === source),
		};
	} finally {
		workspace.close();
	}
}

/** An edit of `entry`, as a dialog opened on it sends it, with `change` applied. */
const editOf = (entry: GlossaryEntry, change: Partial<GlossaryEdit> = {}): GlossaryEdit => ({
	source: entry.source,
	rendering: entry.rendering,
	type: entry.type,
	gender: entry.gender,
	status: entry.status,
	aliases: entry.aliases,
	acceptedRenderings: entry.acceptedRenderings,
	note: entry.note,
	allowShort: entry.allowShort,
	adding: false,
	version: entryVersion(entry),
	...change,
});

/** A new term. */
const newTerm = (change: Partial<GlossaryEdit> = {}): GlossaryEdit => ({
	source: "师父",
	rendering: "Master",
	type: "title",
	gender: "unknown",
	status: "locked",
	aliases: [],
	acceptedRenderings: [],
	note: null,
	allowShort: false,
	adding: true,
	version: null,
	...change,
});

// Refuses chapter 12 for minors when it is sent for translation, which makes the bundle stale.
const { engines: refusing } = fakeEngines("zh", (request) =>
	request.purpose === "translate" && request.body.includes("## Chapter to translate\n\n第12章")
		? { kind: "refusal", category: "sexual content involving minors" }
		: reply("zh", request),
);

describe("saving an entry", () => {
	test("editing a fan-translation entry makes it manual and keeps its counts", async () => {
		const { novel } = await learnedNovel();
		const before = bundle(novel);
		const wang = before.entry("王明");
		if (!wang) throw new Error("the fixture has no 王明");
		expect(wang.origin).toBe("human");

		const saved = await locked(novel, (workspace) =>
			saveGlossaryEntry(
				workspace,
				editOf(wang, {
					rendering: " Ming Wang ",
					acceptedRenderings: ["Ming", "Ming", " ", "Ming Wang"],
					note: "  ",
				}),
			),
		);
		expect(saved).toMatchObject({
			source: "王明",
			rendering: "Ming Wang",
			origin: "manual",
			acceptedRenderings: ["Ming"],
			note: null,
			chapterCount: wang.chapterCount,
			firstSeen: wang.firstSeen,
			reading: wang.reading,
		});
		const after = bundle(novel);
		expect(after.entry("王明")).toEqual(saved);
		// The other entry is untouched and the file stays sorted.
		expect(after.entry("青云宗")).toEqual(before.entry("青云宗"));
		expect(after.entries.map((entry) => entry.source)).toEqual(
			before.entries.map((entry) => entry.source),
		);
	});

	test("the bundle's stamp is unchanged, for a current bundle", async () => {
		const { novel } = await learnedNovel();
		const before = bundle(novel);
		expect(before.stamp).toBe(before.clearance);
		await locked(novel, (workspace) => saveGlossaryEntry(workspace, newTerm()));
		await locked(novel, (workspace) => deleteGlossaryEntry(workspace, "师父"));
		const after = bundle(novel);
		expect(after.stamp).toBe(before.stamp);
		expect(after.clearance).toBe(before.clearance);
	});

	test("a stale bundle stays stale after an edit, and learn keeps the edit when it rebuilds", async () => {
		const { novel } = await learnedNovel();
		const wang = bundle(novel).entry("王明");
		if (!wang) throw new Error("the fixture has no 王明");
		await locked(novel, (workspace) =>
			saveGlossaryEntry(workspace, editOf(wang, { rendering: "Ming Wang" })),
		);
		expect((await tsuzuki(["translate", "-C", novel, "--concurrency", "1"], refusing)).code).toBe(
			0,
		);
		const stale = bundle(novel);
		expect(stale.stamp).not.toBe(stale.clearance);
		const manual = stale.entry("王明");
		if (!manual) throw new Error("the edit is gone");

		// The owner's own entry stays editable while the bundle is stale.
		await locked(novel, (workspace) =>
			saveGlossaryEntry(workspace, editOf(manual, { status: "provisional" })),
		);
		const edited = bundle(novel);
		expect(edited.stamp).toBe(stale.stamp);
		expect(edited.clearance).toBe(stale.clearance);

		expect((await tsuzuki(["learn", "-C", novel], engines)).code).toBe(0);
		const rebuilt = bundle(novel);
		expect(rebuilt.stamp).toBe(rebuilt.clearance);
		expect(rebuilt.entry("王明")).toMatchObject({
			rendering: "Ming Wang",
			status: "provisional",
			origin: "manual",
		});
		// The learned entry next to it was rebuilt from the chapters.
		expect(rebuilt.entry("青云宗")?.origin).toBe("human");
	});

	test("a learned entry cannot be saved as the owner's while the bundle is stale", async () => {
		const { novel } = await learnedNovel();
		expect((await tsuzuki(["translate", "-C", novel, "--concurrency", "1"], refusing)).code).toBe(
			0,
		);
		const stale = bundle(novel);
		const sect = stale.entry("青云宗");
		if (!sect) throw new Error("the fixture has no 青云宗");
		const edit = editOf(sect, { rendering: "Azure Cloud" });
		await expect(locked(novel, (workspace) => saveGlossaryEntry(workspace, edit))).rejects.toThrow(
			GLOSSARY_REFUSALS.staleLearned,
		);
		const workspace = openWorkspace(novel);
		try {
			expect(() => checkGlossaryChange(workspace, { save: edit })).toThrow(
				GLOSSARY_REFUSALS.staleLearned,
			);
		} finally {
			workspace.close();
		}
		expect(bundle(novel).entry("青云宗")).toEqual(sect);
	});

	test("a new term is added as manual and sorted in; a clash is refused with a sentence", async () => {
		const { novel } = await learnedNovel();
		const saved = await locked(novel, (workspace) =>
			saveGlossaryEntry(workspace, newTerm({ aliases: ["师傅", "师父"] })),
		);
		expect(saved).toMatchObject({
			origin: "manual",
			chapterCount: 0,
			reading: null,
			aliases: ["师傅"],
		});
		const sources = bundle(novel).entries.map((entry) => entry.source);
		expect(sources).toEqual(sources.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

		const refusal = (edit: GlossaryEdit) =>
			locked(novel, (workspace) => saveGlossaryEntry(workspace, edit));
		await expect(refusal(newTerm())).rejects.toThrow(alreadyThereText("师父"));
		await expect(refusal(newTerm({ source: "师傅" }))).rejects.toThrow(aliasOfText("师傅", "师父"));
		await expect(refusal(newTerm({ source: "大师", aliases: ["王明"] }))).rejects.toThrow(
			ownEntryText("王明"),
		);
		await expect(refusal(newTerm({ source: "大师", rendering: "  " }))).rejects.toThrow(
			GLOSSARY_REFUSALS.noRendering,
		);
		await expect(refusal(newTerm({ source: " " }))).rejects.toThrow(GLOSSARY_REFUSALS.noSource);
		expect(bundle(novel).entries).toHaveLength(3);
	});
});

test("U29: a clash with a learned entry hidden by a stale bundle names nothing from it", async () => {
	const { novel } = await learnedNovel();
	const before = bundle(novel);
	const sect = before.entry("青云宗");
	if (!sect) throw new Error("the fixture has no 青云宗");
	// Give the learned entry another form, as learn would from the chapters, then make the bundle stale.
	const withAlias = { ...sect, aliases: ["青云"] };
	writeFileSync(
		`${novel}/learned/glossary.json`,
		`${JSON.stringify({ version: 1, sourceLang: "zh", entries: before.entries.map((e) => (e === sect ? withAlias : e)) }, null, 2)}\n`,
	);
	expect((await tsuzuki(["translate", "-C", novel, "--concurrency", "1"], refusing)).code).toBe(0);
	expect(bundle(novel).stamp).not.toBe(bundle(novel).clearance);

	const clashes = [
		newTerm({ source: "青云" }), // the hidden entry's other form
		newTerm({ source: "青云宗" }), // the hidden entry itself
		newTerm({ source: "大师", aliases: ["青云宗"] }), // the hidden entry as one of the other forms
	];
	for (const edit of clashes) {
		const error = await locked(novel, (workspace) => saveGlossaryEntry(workspace, edit)).catch(
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(Error);
		const text = error instanceof Error ? error.message : "";
		expect(text).toBe(GLOSSARY_REFUSALS.hiddenClash);
		for (const leaked of [sect.source, sect.rendering, "青云"]) expect(text).not.toContain(leaked);
	}
	expect(bundle(novel).entries).toEqual(before.entries.map((e) => (e === sect ? withAlias : e)));
});

test("U44: a hand-broken glossary names nothing from it while the bundle is stale", async () => {
	const { novel } = await learnedNovel();
	const path = `${novel}/learned/glossary.json`;
	const good = readFileSync(path, "utf8");
	const { entries } = bundle(novel);
	const sect = bundle(novel).entry("青云宗");
	if (!sect) throw new Error("the fixture has no 青云宗");
	const twice = `${JSON.stringify({ version: 1, sourceLang: "zh", entries: [...entries, sect] }, null, 2)}\n`;
	// The learned entry's source left unquoted, as a slip in an editor would.
	const unparsable = good.replace(`"${sect.source}"`, sect.source);
	const errorOf = (edit: GlossaryEdit) => {
		const workspace = openWorkspace(novel);
		try {
			checkGlossaryChange(workspace, { save: edit });
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		} finally {
			workspace.close();
		}
		return null;
	};

	// While the bundle is current, everything in it may be shown, so the fault is named.
	writeFileSync(path, twice);
	expect(errorOf(newTerm())).toContain(`${sect.source} is listed twice.`);

	writeFileSync(path, good);
	expect((await tsuzuki(["translate", "-C", novel, "--concurrency", "1"], refusing)).code).toBe(0);
	expect(bundle(novel).stamp).not.toBe(bundle(novel).clearance);
	for (const broken of [twice, unparsable]) {
		writeFileSync(path, broken);
		const text = errorOf(newTerm());
		expect(text).toBe(GLOSSARY_REFUSALS.unreadableWhileStale);
		for (const leaked of [sect.source, sect.rendering, sect.source.slice(0, 1)]) {
			expect(text).not.toContain(leaked);
		}
		const saved = await locked(novel, (workspace) => saveGlossaryEntry(workspace, newTerm())).catch(
			(e: unknown) => (e instanceof Error ? e.message : String(e)),
		);
		expect(saved).toBe(GLOSSARY_REFUSALS.unreadableWhileStale);
		expect(readFileSync(path, "utf8")).toBe(broken);
	}
});

test("U44: the glossary page refuses an unparsable glossary with a sentence that quotes nothing from it", async () => {
	const { novel } = await learnedNovel();
	const path = `${novel}/learned/glossary.json`;
	writeFileSync(path, readFileSync(path, "utf8").replace(`"青云宗"`, "青云宗"));
	const workspace = openWorkspace(novel);
	try {
		let text = "";
		try {
			learnedView(workspace);
		} catch (error) {
			text = error instanceof Error ? error.message : String(error);
		}
		expect(text).toBe(
			"learned/glossary.json in the novel folder is not valid JSON. Fix it by hand, or run learn again to write it.",
		);
		expect(text).not.toContain("青");
	} finally {
		workspace.close();
	}
});

test("U23: a glossary file linked out of the novel is refused and none of its text is read", async () => {
	const { root, novel } = await learnedNovel();
	const secret = "外面的秘密";
	const outside = join(root, "outside.json");
	writeFileSync(
		outside,
		JSON.stringify({ version: 1, sourceLang: "zh", entries: [{ ...newTerm(), source: secret }] }),
	);
	rmSync(`${novel}/learned/glossary.json`);
	symlinkSync(outside, `${novel}/learned/glossary.json`);
	const workspace = openWorkspace(novel);
	try {
		const error = (() => {
			try {
				checkGlossaryChange(workspace, { save: newTerm() });
			} catch (e) {
				return e;
			}
			return null;
		})();
		expect(error).toBeInstanceOf(Error);
		const text = error instanceof Error ? error.message : "";
		expect(text).toContain("leads out of the novel folder");
		expect(text).not.toContain(secret);
	} finally {
		workspace.close();
	}
});

test("U23: the glossary page refuses a learned file linked out of the novel, and shows none of it", async () => {
	const { root, novel } = await learnedNovel();
	const secret = "A style guide that lives outside the novel folder.";
	writeFileSync(join(root, "outside.md"), secret);
	rmSync(`${novel}/learned/style-guide.md`);
	symlinkSync(join(root, "outside.md"), `${novel}/learned/style-guide.md`);
	const workspace = openWorkspace(novel);
	try {
		expect(() => learnedView(workspace)).toThrow("leads out of the novel folder");
		let text = "";
		try {
			learnedView(workspace);
		} catch (error) {
			text = error instanceof Error ? error.message : "";
		}
		expect(text).not.toContain(secret);
	} finally {
		workspace.close();
	}
});

test("the check before the lock refuses as the save would, and never writes", async () => {
	const { novel } = await learnedNovel();
	const path = `${novel}/learned/glossary.json`;
	const before = readFileSync(path, "utf8");
	const workspace = openWorkspace(novel);
	try {
		expect(() => checkGlossaryChange(workspace, { save: newTerm({ source: "王明" }) })).toThrow(
			alreadyThereText("王明"),
		);
		expect(() => checkGlossaryChange(workspace, { delete: "王明" })).toThrow(
			GLOSSARY_REFUSALS.onlyManual,
		);
		checkGlossaryChange(workspace, { save: newTerm() });
	} finally {
		workspace.close();
	}
	expect(readFileSync(path, "utf8")).toBe(before);
});

test("U56: a save of an entry Learn rebuilt since the dialog opened is refused, and writes nothing", async () => {
	const { novel } = await learnedNovel();
	const page = () => {
		const workspace = openWorkspace(novel);
		try {
			return learnedView(workspace).glossary.find((entry) => entry.source === "王明");
		} finally {
			workspace.close();
		}
	};
	const opened = page();
	if (!opened) throw new Error("the fixture has no 王明");

	// Learn rebuilds 王明 while the dialog is open.
	const workspace = openWorkspace(novel, { exclusive: "learn" });
	try {
		const learned = workspace.loadLearned();
		if (!learned) throw new Error("nothing learned");
		const entries = learned.glossary.entries.map((entry) =>
			entry.source === "王明" ? { ...entry, rendering: "Wang the Rebuilt" } : entry,
		);
		workspace.saveLearned(
			{ glossary: { ...learned.glossary, entries } },
			workspace.store.clearance(),
		);
	} finally {
		workspace.close();
	}
	const path = `${novel}/learned/glossary.json`;
	const before = readFileSync(path, "utf8");

	const stale = editOf(opened, { note: "mine" });
	const reader = openWorkspace(novel);
	try {
		expect(() => checkGlossaryChange(reader, { save: stale })).toThrow(GLOSSARY_REFUSALS.changed);
	} finally {
		reader.close();
	}
	await expect(locked(novel, (w) => saveGlossaryEntry(w, stale))).rejects.toThrow(
		GLOSSARY_REFUSALS.changed,
	);
	expect(readFileSync(path, "utf8")).toBe(before);

	// The entry as the page shows it now saves, over the rebuilt fields.
	const now = page();
	if (!now) throw new Error("王明 is gone");
	expect(now.version).not.toBe(opened.version);
	await locked(novel, (w) => saveGlossaryEntry(w, editOf(now, { note: "mine" })));
	expect(bundle(novel).entry("王明")).toMatchObject({
		rendering: "Wang the Rebuilt",
		origin: "manual",
		note: "mine",
	});
});

describe("deleting an entry", () => {
	test("a learned entry is refused and stays; a manual one goes", async () => {
		const { novel } = await learnedNovel();
		await expect(
			locked(novel, (workspace) => deleteGlossaryEntry(workspace, "王明")),
		).rejects.toThrow(GLOSSARY_REFUSALS.onlyManual);
		expect(bundle(novel).entry("王明")).toBeDefined();

		await locked(novel, (workspace) => saveGlossaryEntry(workspace, newTerm()));
		await locked(novel, (workspace) => deleteGlossaryEntry(workspace, "师父"));
		expect(bundle(novel).entry("师父")).toBeUndefined();
	});
});

test("before learn there is nothing to change", async () => {
	const { novel } = await learnedNovel();
	await locked(novel, async (workspace) => {
		rmSync(workspace.paths.glossary);
		await expect(saveGlossaryEntry(workspace, newTerm())).rejects.toThrow(
			GLOSSARY_REFUSALS.notLearned,
		);
	});
});

test("an edit during a run is refused with the busy sentence and changes nothing", async () => {
	const { root, novel } = await learnedNovel();
	const slow = createFakeEngine({ delayMs: 200, respond: (request) => reply("zh", request) });
	const runs = createRunManager({
		novelDir: (id) => novelDir(id, root),
		engines: () => () => ({ kind: "ready", engine: slow }),
	});
	managers.push(runs);
	const before = readFileSync(`${novel}/learned/glossary.json`, "utf8");
	await runs.start("novel", {
		command: "translate",
		range: null,
		limit: null,
		retryFlagged: false,
		retryRefused: false,
		run: {},
	});
	await expect(
		runs.task("novel", "glossary", (workspace) => saveGlossaryEntry(workspace, newTerm())),
	).rejects.toThrow("A translate run is already going for this novel.");
	expect(readFileSync(`${novel}/learned/glossary.json`, "utf8")).toBe(before);
});
