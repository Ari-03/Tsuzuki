// Public surface of the store package: the SQLite store, the workspace folder and config parsing.

export { parseConfig } from "./config.ts";
export { openStore } from "./db.ts";
export {
	initWorkspace,
	type LockStatus,
	lockStatus,
	novelRevision,
	openWorkspace,
	workspacePaths,
} from "./workspace.ts";
