// The app's router. TanStack Start calls `getRouter` once per request on the
// server and once in the browser.

import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen.ts";

/** Builds the router from the generated route tree (`routeTree.gen.ts`, git-ignored). */
export function getRouter() {
	return createRouter({ routeTree, scrollRestoration: true });
}
