// The EPUB download's response (GET /api/novels/$novel/epub), apart from the
// route so it is tested without a build. It sends the bytes `epubState`
// hashed, never a path read again later (B3, U27).

import type { Workspace } from "../../../src/core/store.ts";
import { epubDownload } from "./views.ts";

/** A plain-text response with a sentence. */
export const plainResponse = (status: number, text: string) =>
	new Response(text, { status, headers: { "content-type": "text/plain; charset=utf-8" } });

// A file name for Content-Disposition: plain ASCII for old clients, the real (often CJK) name in filename*.
function attachment(name: string): string {
	const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
	return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * The download as the route answers it: 404 with a sentence before the first
 * build, 409 with a sentence for a file its manifest does not vouch for, else
 * the checked bytes as an attachment.
 */
export function epubResponse(workspace: Workspace): Response {
	const download = epubDownload(workspace);
	if ("refused" in download) return plainResponse(download.status, download.refused);
	// A copy on its own ArrayBuffer, the body type Response takes; still the bytes that were hashed.
	return new Response(new Uint8Array(download.bytes), {
		headers: {
			"content-type": "application/epub+zip",
			"content-disposition": attachment(download.name),
			"cache-control": "no-store",
		},
	});
}
