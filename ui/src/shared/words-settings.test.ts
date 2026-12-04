import { describe, expect, test } from "bun:test";
import { ENGINE_SETUP } from "../../../src/app/index.ts";
import { busyText, providerText, serverText, spentText } from "./words-settings.ts";

const openai = (available: boolean) => ({
	available,
	reason: available ? null : "OPENAI_API_KEY is not set",
	setup: ENGINE_SETUP["openai-api"],
});

describe("settings words", () => {
	test("a ready provider says what the novel uses it for", () => {
		expect(providerText(openai(true), { translate: true, cheap: true })).toEqual({
			state: "Ready",
			detail: "This novel uses it for translating and chapter notes.",
		});
		expect(providerText(openai(true), {}).detail).toBe("This novel does not use it.");
	});

	test("an unavailable provider gives the reason, the setup sentence and how to restart", () => {
		const text = providerText(openai(false), { fallback: true });
		expect(text.state).toBe("Unavailable");
		expect(text.detail).toStartWith(
			"OPENAI_API_KEY is not set. Set OPENAI_API_KEY. Do this in the terminal",
		);
		expect(text.detail).toContain("start it again with `tsuzuki ui`");
		expect(text.detail).toEndWith(
			"This novel uses it for the backup after a refusal. Until it is ready, chapters the translate model declines are not tried again.",
		);
	});

	test("an unavailable provider the novel translates with blocks those steps", () => {
		const text = providerText(openai(false), { translate: true });
		expect(text.detail).toEndWith("The steps that use it cannot start until it is ready.");
	});

	test("busyText waits for a run or a task, and is null when idle", () => {
		expect(busyText(null)).toBeNull();
		expect(busyText({ kind: "run" })).toContain("run panel above");
		expect(busyText({ kind: "task", command: "import" })).toContain("Save when it is done.");
	});

	test("spend and server lines", () => {
		expect(spentText(12.1, true)).toBe("~$12.10 spent so far");
		expect(serverText({ bun: "1.4.0", pricesAsOf: "2026-12-03", fake: false })).toBe(
			"Running on bun 1.4.0. Prices were checked on 2026-12-03.",
		);
		expect(serverText({ bun: "1.4.0", pricesAsOf: "2026-12-03", fake: true })).toContain(
			"fake engine",
		);
	});
});
