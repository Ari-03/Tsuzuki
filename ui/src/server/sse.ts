// Server-Sent Events for a novel's event stream (DESIGN section 6): each event
// is one `event:` and one `data:` line, and a `: ping` comment keeps the
// connection open, since browsers and proxies drop a silent one.

import type { NovelEvent } from "../shared/events.ts";

/** How often the heartbeat comment goes out. Tests inject a shorter interval. */
export type SseOptions = { heartbeatMs?: number };

// The data line is the whole event, so `decodeEvent` checks `type` on both sides.
const frame = (event: NovelEvent) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/**
 * A `text/event-stream` response fed by `subscribe` (which delivers `hello`
 * at once). It sends `: ping` every 5 seconds and unsubscribes when the
 * request is aborted or the client cancels the stream.
 */
export function sseResponse(
	subscribe: (listener: (event: NovelEvent) => void) => () => void,
	signal: AbortSignal,
	options: SseOptions = {},
): Response {
	const encoder = new TextEncoder();
	let close = () => {};
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			let open = true;
			let unsubscribe = () => {};
			let heartbeat: ReturnType<typeof setInterval> | undefined;
			close = () => {
				if (!open) return;
				open = false;
				clearInterval(heartbeat);
				unsubscribe();
				signal.removeEventListener("abort", close);
				try {
					controller.close();
				} catch {
					// Already closed or cancelled by the client.
				}
			};
			const send = (text: string) => {
				if (!open) return;
				try {
					controller.enqueue(encoder.encode(text));
				} catch {
					close();
				}
			};
			unsubscribe = subscribe((event) => send(frame(event)));
			if (!open) return unsubscribe();
			heartbeat = setInterval(() => send(": ping\n\n"), options.heartbeatMs ?? 5000);
			if (signal.aborted) close();
			else signal.addEventListener("abort", close, { once: true });
		},
		cancel() {
			close();
		},
	});
	return new Response(body, {
		headers: {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-cache, no-transform",
		},
	});
}
