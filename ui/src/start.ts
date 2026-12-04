// Request middleware for every page, server function and server route: the
// loopback guard first (which also forbids framing on what it answers), then
// the framework's CSRF check for server functions.
// A custom start.ts turns off the automatic CSRF middleware, so it is added here
// by hand (DESIGN section 2, trap 10).

import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";
import { checkRequest, denyFraming } from "./server/guard.ts";
import { runtime } from "./server/runtime.ts";

const loopbackOnly = createMiddleware().server(async ({ request, next }) => {
	const refusal = checkRequest(request, runtime().port);
	if (refusal) {
		denyFraming(refusal.headers);
		throw refusal;
	}
	const result = await next();
	denyFraming(result.response.headers);
	return result;
});

/** The app's Start instance; the framework picks it up from this file. */
export const startInstance = createStart(() => ({
	requestMiddleware: [
		loopbackOnly,
		createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" }),
	],
}));
