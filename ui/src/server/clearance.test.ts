// When the pipeline page shows the clearance card (DESIGN section 10):
// `pipelineView(...).clearance` from the minors refusal through the three
// steps that continue the translation, and never on an ordinary novel.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Workspace } from "../../../src/core/store.ts";
import { openWorkspace } from "../../../src/store/index.ts";
import { fakeEngines, HUMAN, prepareNovel, reply, tsuzuki } from "../../../tests/e2e/helpers.ts";
import { pipelineView } from "./views.ts";

let novel = "";
let cleanup = () => {};
const { engines } = fakeEngines("zh");
// Refuses chapter 12 for minors whenever it is sent for translation.
const { engines: refusing } = fakeEngines("zh", (request) =>
	request.purpose === "translate" && request.body.includes("## Chapter to translate\n\n第12章")
		? { kind: "refusal", category: "sexual content involving minors" }
		: reply("zh", request),
);

beforeAll(async () => {
	({ novel, cleanup } = await prepareNovel("zh", engines));
});
afterAll(() => cleanup());

const pipeline = () => {
	const workspace = openWorkspace(novel);
	try {
		return pipelineView(workspace, engines);
	} finally {
		workspace.close();
	}
};

const step = (id: string) => pipeline().steps.find((s) => s.id === id)?.state;

// The stages run in order on one novel, as the owner would click through them.
describe("the clearance card", () => {
	test("an ordinary novel has none, though its first alignment raised the generation", () => {
		expect(pipeline().clearance).toBeNull();
	});

	test("a refusal naming minors opens it with the store's reason", async () => {
		await tsuzuki(["translate", "-C", novel, "--concurrency", "1"], refusing);
		const view = pipeline();
		expect(view.clearance).toEqual({
			reason: "raw chapter 12 was flagged for sexual content involving minors",
			translationBegun: true,
		});
		expect(view.next).toBe("learn");
	});

	test("it stays open after learn, while the notes are from before", async () => {
		expect((await tsuzuki(["learn", "-C", novel], engines)).code).toBe(0);
		expect(step("learn")).toBe("done");
		expect(pipeline().clearance?.reason).toBe(
			"raw chapter 12 was flagged for sexual content involving minors",
		);
	});

	test("it stays open after prepass, until translation continues", async () => {
		expect((await tsuzuki(["prepass", "-C", novel], engines)).code).toBe(0);
		expect(step("prepass")).toBe("done");
		expect(pipeline().clearance).not.toBeNull();
	});

	test("it closes once translation continues without the blocked chapter", async () => {
		expect((await tsuzuki(["translate", "-C", novel], engines)).code).toBe(0);
		const view = pipeline();
		expect(view.clearance).toBeNull();
		expect(view.numbers.translate.blocked).toBe(1);
	});
});

test("learning and noting again without a raise does not open it", async () => {
	const fixtures = await prepareNovel("zh", engines);
	try {
		const dir = fixtures.novel;
		for (const args of [["translate", "--limit", "1"], ["learn"], ["prepass"]]) {
			const [command = "", ...rest] = args;
			expect((await tsuzuki([command, "-C", dir, ...rest], engines)).code).toBe(0);
		}
		const workspace = openWorkspace(dir);
		try {
			expect(pipelineView(workspace, engines).clearance).toBeNull();
		} finally {
			workspace.close();
		}
	} finally {
		fixtures.cleanup();
	}
});

// U31: the card follows what is set aside, not how the last run ended. The raise
// comes after a translate run that finished; rows are moved by hand so the
// stages do not depend on which rows the translate step would restamp.
test("U31: the card is open while a translation is stale or no translate run started since the raise", async () => {
	const fixtures = await prepareNovel("zh", engines);
	try {
		const dir = fixtures.novel;
		const cli = async (...args: string[]) =>
			expect((await tsuzuki([args[0] ?? "", "-C", dir, ...args.slice(1)], engines)).code).toBe(0);
		const view = () => {
			const workspace = openWorkspace(dir);
			try {
				return pipelineView(workspace, engines);
			} finally {
				workspace.close();
			}
		};
		const write = (fn: (workspace: Workspace) => void) => {
			const workspace = openWorkspace(dir, { exclusive: "test" });
			try {
				fn(workspace);
			} finally {
				workspace.close();
			}
		};
		// Saves raw chapter `index`'s latest translate row again at `generation`.
		const resave = (workspace: Workspace, index: number, generation: number) => {
			const row = workspace.store.latestTranslation(index, "translate");
			if (!row) throw new Error(`raw ${index} has no translate row`);
			workspace.store.saveTranslation({ ...row, generation }, []);
		};
		const translated = [HUMAN + 1, HUMAN + 2];

		await cli("translate", "--limit", "2");
		expect(view().clearance).toBeNull();
		// A content check finds minors in a chapter that was clean: the generation rises.
		write(({ store }) => {
			const notes = store.getNotes(HUMAN + 3);
			if (!notes) throw new Error("no notes");
			store.saveNotes({
				...notes,
				contentFlags: { ...notes.contentFlags, minorsInSexualContent: true },
			});
		});
		expect(view().clearance).toMatchObject({ translationBegun: true });
		await cli("learn");
		await cli("prepass");

		// Learn and notes are current again, the two rows are stale, and no translate run started.
		expect(view().clearance).not.toBeNull();

		// No stale row, but still no translate run since the raise.
		write((w) => {
			for (const i of translated) resave(w, i, w.store.clearance());
		});
		expect(view().clearance).not.toBeNull();

		// A translate run since the raise that left a stale row behind.
		write((w) => {
			resave(w, HUMAN + 1, w.store.clearance() - 1);
			w.store.endRun(w.store.startRun("translate"), "finished");
		});
		expect(view().clearance).not.toBeNull();

		// A translate run since the raise and no stale row: closed.
		write((w) => resave(w, HUMAN + 1, w.store.clearance()));
		expect(view().clearance).toBeNull();
	} finally {
		fixtures.cleanup();
	}
});
