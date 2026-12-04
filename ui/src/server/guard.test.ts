import { describe, expect, test } from "bun:test";
import { checkRequest } from "./guard.ts";

const PORT = 4777;

// A request to the app with the given method and headers (Host defaults to the app's own).
function request(method: string, headers: Record<string, string> = {}): Request {
	return new Request(`http://127.0.0.1:${PORT}/`, {
		method,
		headers: { host: `127.0.0.1:${PORT}`, ...headers },
	});
}

describe("checkRequest", () => {
	test("passes a GET with the app's own Host, with or without Origin", () => {
		expect(checkRequest(request("GET"), PORT)).toBeNull();
		expect(checkRequest(request("GET", { origin: `http://127.0.0.1:${PORT}` }), PORT)).toBeNull();
		expect(checkRequest(request("GET", { host: `localhost:${PORT}` }), PORT)).toBeNull();
	});

	test("passes a same-origin POST", () => {
		const post = request("POST", {
			origin: `http://127.0.0.1:${PORT}`,
			"sec-fetch-site": "same-origin",
		});
		expect(checkRequest(post, PORT)).toBeNull();
	});

	test("refuses a foreign Host, including a rebound name and another port", () => {
		for (const host of ["evil.example", `evil.example:${PORT}`, "127.0.0.1:4778", "127.0.0.1"]) {
			expect(checkRequest(request("GET", { host }), PORT)?.status).toBe(403);
		}
	});

	test("refuses a foreign Origin", () => {
		for (const origin of ["http://evil.example", `https://127.0.0.1:${PORT}`, "null"]) {
			expect(checkRequest(request("GET", { origin }), PORT)?.status).toBe(403);
		}
		const mixed = request("GET", { host: `localhost:${PORT}`, origin: `http://127.0.0.1:${PORT}` });
		expect(checkRequest(mixed, PORT)?.status).toBe(403);
	});

	test("refuses a POST without Origin", () => {
		expect(checkRequest(request("POST"), PORT)?.status).toBe(403);
		expect(checkRequest(request("DELETE"), PORT)?.status).toBe(403);
	});

	test("refuses a cross-site GET or HEAD, and passes one from the app, a bookmark or the address bar", () => {
		for (const method of ["GET", "HEAD"]) {
			expect(checkRequest(request(method, { "sec-fetch-site": "cross-site" }), PORT)?.status).toBe(
				403,
			);
			for (const site of ["same-origin", "none"]) {
				expect(checkRequest(request(method, { "sec-fetch-site": site }), PORT)).toBeNull();
			}
		}
	});

	test("refuses a POST whose Sec-Fetch-Site is not same-origin", () => {
		for (const site of ["cross-site", "same-site", "none"]) {
			const post = request("POST", { origin: `http://127.0.0.1:${PORT}`, "sec-fetch-site": site });
			expect(checkRequest(post, PORT)?.status).toBe(403);
		}
	});
});
