import { describe, expect, test } from "bun:test";
import { createEngine } from "./factory.ts";

describe("createEngine", () => {
	test("openai-api is unavailable without OPENAI_API_KEY", () => {
		expect(createEngine("openai-api", {})).toEqual({
			kind: "unavailable",
			id: "openai-api",
			reason: "OPENAI_API_KEY is not set",
		});
		expect(createEngine("openai-api", { OPENAI_API_KEY: "" }).kind).toBe("unavailable");
	});

	test("openai-api is ready with OPENAI_API_KEY", () => {
		const availability = createEngine("openai-api", { OPENAI_API_KEY: "sk-test" });
		expect(availability.kind).toBe("ready");
		if (availability.kind === "ready") expect(availability.engine.id).toBe("openai-api");
	});

	test("claude-plan is unavailable in v1", () => {
		expect(createEngine("claude-plan", {})).toEqual({
			kind: "unavailable",
			id: "claude-plan",
			reason: "not implemented in v1",
		});
	});

	test("claude-api builds without touching the network", () => {
		const availability = createEngine("claude-api", {});
		if (availability.kind === "ready") expect(availability.engine.id).toBe("claude-api");
		else expect(availability.reason).not.toBe("");
	});
});
