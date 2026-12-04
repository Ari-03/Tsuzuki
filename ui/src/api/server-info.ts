// Facts about the running server for the placeholder page. Read-only.

import { createServerFn } from "@tanstack/react-start";
import { runtime } from "../server/runtime.ts";

/** The library folder, the bun version and whether the fake engine is on. */
export const getServerInfo = createServerFn({ method: "GET" }).handler(() => {
	const { libraryRoot, fake } = runtime();
	return { libraryRoot, bun: Bun.version, fake };
});
