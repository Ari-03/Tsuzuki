// The request guard (DESIGN section 7, point 2): a pure check that runs before
// every page, server function, server route and static file. Also the headers
// that keep other sites from framing the app (point 9).

const SAFE_METHODS = new Set(["GET", "HEAD"]);

const forbidden = (reason: string) =>
	new Response(`Forbidden: ${reason}`, {
		status: 403,
		headers: { "content-type": "text/plain; charset=utf-8" },
	});

/**
 * Returns a 403 response for a request that did not come from this app's own
 * page on loopback, or null to let it through:
 * - `Host` must be `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding);
 * - `Origin`, when sent, must be `http://<Host>`;
 * - `Sec-Fetch-Site` must never be `cross-site`, so another site cannot even
 *   fetch a page, the event stream or the EPUB (Fable F6);
 * - anything but GET and HEAD must carry `Origin`, and `Sec-Fetch-Site`, when
 *   sent, must be `same-origin`.
 */
export function checkRequest(request: Request, port: number): Response | null {
	const host = request.headers.get("host");
	if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
		return forbidden("unknown host");
	}
	const origin = request.headers.get("origin");
	if (origin !== null && origin !== `http://${host}`) return forbidden("foreign origin");
	const site = request.headers.get("sec-fetch-site");
	if (site === "cross-site") return forbidden("cross-site request");
	if (!SAFE_METHODS.has(request.method)) {
		if (origin === null) return forbidden("missing origin");
		if (site !== null && site !== "same-origin") return forbidden("cross-site request");
	}
	return null;
}

/**
 * Forbids every other page from showing this app in a frame, so a hostile page
 * cannot overlay it and steer the owner's clicks. Set on every response.
 */
export function denyFraming(headers: Headers): void {
	headers.set("content-security-policy", "frame-ancestors 'none'");
	headers.set("x-frame-options", "DENY");
}
