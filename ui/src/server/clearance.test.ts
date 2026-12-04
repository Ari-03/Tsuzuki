// When the pipeline page shows the clearance card (DESIGN section 10):
// `pipelineView(...).clearance` from the minors refusal through the three
// steps that continue the translation, and never on an ordinary novel.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { openWorkspace } from "../../../src/store/index.ts";
import { fakeEngines, prepareNovel, reply, tsuzuki } from "../../../tests/e2e/helpers.ts";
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
