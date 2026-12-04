import { expect, test } from "bun:test";
import { chrF } from "./index.ts";

test("chrF bounds and ordering", () => {
	const reference = "Wang Ming walked slowly into the dark room.";
	expect(chrF(reference, reference)).toBe(1);
	expect(chrF("abc def", "xyz uvw")).toBe(0);
	const paraphrase = chrF("Wang Ming walked into the dark room slowly.", reference);
	const unrelated = chrF("The market sold fresh fish every morning.", reference);
	expect(paraphrase).toBeGreaterThan(unrelated);
	expect(paraphrase).toBeLessThan(1);
	expect(unrelated).toBeGreaterThanOrEqual(0);
});

test("chrF ignores whitespace", () => {
	expect(chrF("a b  c", "abc")).toBe(1);
});
