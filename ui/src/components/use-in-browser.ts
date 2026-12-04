import { useEffect, useState } from "react";

/**
 * False during the server render and the browser's first render, true once
 * React runs the page in the browser. Text drawn from the browser's clock or
 * time zone, and buttons that need React, wait for it so hydration matches.
 */
export function useInBrowser(): boolean {
	const [inBrowser, setInBrowser] = useState(false);
	useEffect(() => setInBrowser(true), []);
	return inBrowser;
}
