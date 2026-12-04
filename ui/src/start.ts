// Request middleware for every page, server function and server route: the
// loopback guard first, then the framework's CSRF check for server functions.
// A custom start.ts turns off the automatic CSRF middleware, so it is added here
// by hand (DESIGN section 2, trap 10).

import { createCsrfMiddleware, createMiddleware, createStart } from "@tanstack/react-start";
import { checkRequest } from "./server/guard.ts";
import { runtime } from "./server/runtime.ts";

const loopbackOnly = createMiddleware().server(({ request, next }) => {
	const refusal = checkRequest(request, runtime().port);
	if (refusal) throw refusal;
	return next();
});

/** The app's Start instance; the framework picks it up from this file. */
export const startInstance = createStart(() => ({
	requestMiddleware: [
		loopbackOnly,
		createCsrfMiddleware({ filter: (ctx) => ctx.handlerType === "serverFn" }),
	],
}));
