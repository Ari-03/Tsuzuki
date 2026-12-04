import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunningServer, serve } from "../../server.ts";

const built = existsSync(join(import.meta.dir, "../../dist/server/server.js"));
if (!built)
	console.warn("serve.test.ts skipped: ui/dist is missing. Run `bun run build:ui` first.");

let library = "";
let server: RunningServer | null = null;
let port = 0;

// Sends one raw HTTP/1.1 GET, so neither the path nor Host is normalised by a client.
function rawGet(
	path: string,
	host = `127.0.0.1:${port}`,
): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1");
		let text = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			text += chunk;
		});
		socket.on("error", reject);
		socket.on("end", () => {
			const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0);
			resolve({ status, body: text.slice(text.indexOf("\r\n\r\n") + 4) });
		});
		socket.write(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
	});
}

describe.skipIf(!built)("serve", () => {
	beforeAll(async () => {
		library = mkdtempSync(join(tmpdir(), "tsuzuki-serve-"));
		server = await serve({ port: 0, novels: library });
		port = Number(new URL(server.url).port);
	});

	afterAll(async () => {
		await server?.stop();
		globalThis.tsuzukiUiRuntime = undefined; // later test files rebuild it from the environment
		rmSync(library, { recursive: true, force: true });
	});

	test("listens on loopback on a free port", () => {
		expect(server?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(port).toBeGreaterThan(0);
	});

	test("answers / with the placeholder page", async () => {
		const response = await fetch(`http://127.0.0.1:${port}/`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/html");
		const html = await response.text();
		expect(html).toContain("<html");
		expect(html).toContain(library);
		expect(html).toContain(Bun.version);
	});

	test("forbids framing on pages, static files and refusals", async () => {
		const asset = (await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text())).match(
			/\/assets\/[^"]+\.js/,
		)?.[0];
		expect(asset).toBeDefined();
		const responses = [
			await fetch(`http://127.0.0.1:${port}/`),
			await fetch(`http://127.0.0.1:${port}${asset}`),
			await fetch(`http://127.0.0.1:${port}/`, { headers: { origin: "http://evil.example" } }),
		];
		expect(responses.map((r) => r.status)).toEqual([200, 200, 403]);
		for (const response of responses) {
			expect(response.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
			expect(response.headers.get("x-frame-options")).toBe("DENY");
		}
	});

	test("refuses a foreign Host with 403", async () => {
		expect((await rawGet("/", "evil.example")).status).toBe(403);
		expect((await rawGet("/", `evil.example:${port}`)).status).toBe(403);
	});

	test("does not serve files outside dist/client", async () => {
		for (const path of ["/../package.json", "/%2e%2e/package.json", "/..%2fserver.ts"]) {
			const { status, body } = await rawGet(path);
			expect(status).toBe(404);
			expect(body).not.toContain("@tsuzuki/ui");
		}
	});
});
