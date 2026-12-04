// The server bundle's entry (built to dist/server/server.js); TanStack Start
// picks this file up by name. The default export is the framework's request
// handler. The named exports are what ui/server.ts and the browser-test harness
// call, taken from the bundle so the process holds one copy of each module.
// Importing them from source instead would load a second copy of the engines,
// and `instanceof EngineError` in the bundle's run code would miss every real
// provider error (round 6, ACCEPTANCE criterion 21).

import handler from "@tanstack/react-start/server-entry";

export { checkRequest, denyFraming } from "./server/guard.ts";
/** The run manager; the browser-test harness drives and stops runs through it. */
export { manager } from "./server/runs.ts";
export { configureRuntime } from "./server/runtime.ts";

export default handler;
