// The novel's live state in the browser (DESIGN section 6): one EventSource per
// open novel, the current activity, the last run's end, and a short feed of
// saved chapters and notices. Page data stays in route loaders; this only
// tells the router when to load it again.

import { useRouter } from "@tanstack/react-router";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import type { JobOutcome } from "../../../src/app/index.ts";
import { type Activity, decodeEvent, type NovelEvent, type RunEnd } from "../shared/events.ts";

/** How many feed items the client keeps. */
const FEED_SIZE = 50;

/** One line of the run panel's "latest" list, newest first. */
export type FeedItem = { id: number } & (
	| { kind: "job"; runId: number; label: string; rawIndex: number | null; result: JobOutcome }
	| { kind: "notice"; level: "info" | "warn"; text: string }
);

/** What `useNovelEvents` returns. */
export type NovelEventsState = {
	/** What runs in this novel right now, as the server last said. */
	activity: Activity | null;
	/** How the last run ended, until the owner dismisses it. */
	last: RunEnd | null;
	feed: FeedItem[];
	/** False while the stream is reconnecting. */
	connected: boolean;
	/** Hides `last` for good (remembered in this browser). */
	dismissLast: () => void;
};

const Context = createContext<NovelEventsState | null>(null);

const EVENT_TYPES = ["hello", "snapshot", "job", "notice", "end"] as const;

const dismissedKey = (novel: string) => `tsuzuki:dismissed-end:${novel}`;

// localStorage can be missing or refuse (private windows); losing the dismissal only shows the card again.
function readDismissed(novel: string): number | null {
	try {
		const value = Number(localStorage.getItem(dismissedKey(novel)));
		return Number.isFinite(value) && value > 0 ? value : null;
	} catch {
		return null;
	}
}

function writeDismissed(novel: string, at: number): void {
	try {
		localStorage.setItem(dismissedKey(novel), String(at));
	} catch {
		// Remembered for this page only.
	}
}

/**
 * Opens the novel's event stream for the pages inside it. Calls
 * `router.invalidate()` on `end`, at most once a second on `job` and on a run
 * snapshot with a new budget (already saved to tsuzuki.json), and on every
 * `hello` after the first (a reconnect, or a restarted server).
 */
export function NovelEvents({ novel, children }: { novel: string; children: ReactNode }) {
	const router = useRouter();
	const [activity, setActivity] = useState<Activity | null>(null);
	const [last, setLast] = useState<RunEnd | null>(null);
	const [feed, setFeed] = useState<FeedItem[]>([]);
	const [connected, setConnected] = useState(false);
	const [dismissed, setDismissed] = useState<number | null>(null);

	useEffect(() => {
		setDismissed(readDismissed(novel));
		setFeed([]);
		const source = new EventSource(`/api/novels/${encodeURIComponent(novel)}/events`);
		let hellos = 0;
		let nextId = 0;
		let refreshedAt = 0;
		// The budget of the last run snapshot, so pages showing the budget catch up with a change.
		let budget: number | null | undefined;
		let soon: ReturnType<typeof setTimeout> | null = null;

		const refresh = () => {
			refreshedAt = Date.now();
			void router.invalidate();
		};
		const refreshSoon = () => {
			soon ??= setTimeout(
				() => {
					soon = null;
					refresh();
				},
				Math.max(0, 1000 - (Date.now() - refreshedAt)),
			);
		};
		const push = (item: FeedItem) => setFeed((items) => [item, ...items].slice(0, FEED_SIZE));

		const apply = (event: NovelEvent) => {
			switch (event.type) {
				case "hello":
					setActivity(event.activity);
					setLast(event.last);
					budget = event.activity?.kind === "run" ? event.activity.snapshot.budgetUsd : undefined;
					hellos += 1;
					if (hellos > 1) refresh();
					return;
				case "snapshot": {
					setActivity(event.activity);
					if (event.activity.kind !== "run") return;
					const { budgetUsd } = event.activity.snapshot;
					if (budget !== undefined && budgetUsd !== budget) refreshSoon();
					budget = budgetUsd;
					return;
				}
				case "job": {
					const { type: _, ...job } = event;
					push({ id: nextId++, kind: "job", ...job });
					refreshSoon();
					return;
				}
				case "notice":
					push({ id: nextId++, kind: "notice", level: event.level, text: event.text });
					return;
				case "end":
					setActivity(null);
					setLast(event.end);
					refresh();
					return;
			}
		};

		for (const type of EVENT_TYPES) {
			source.addEventListener(type, (message) => {
				const event = decodeEvent(type, message.data);
				if (event) apply(event);
			});
		}
		source.onopen = () => setConnected(true);
		source.onerror = () => setConnected(false);
		return () => {
			source.close();
			if (soon !== null) clearTimeout(soon);
		};
	}, [novel, router]);

	const state: NovelEventsState = {
		activity,
		last: last !== null && last.at !== dismissed ? last : null,
		feed,
		connected,
		dismissLast: () => {
			if (last === null) return;
			setDismissed(last.at);
			writeDismissed(novel, last.at);
		},
	};
	return <Context.Provider value={state}>{children}</Context.Provider>;
}

/** The novel's live state. Only inside `NovelEvents` (the novel layout provides it). */
export function useNovelEvents(): NovelEventsState {
	const state = useContext(Context);
	if (state === null) throw new Error("useNovelEvents is used outside a novel page.");
	return state;
}
